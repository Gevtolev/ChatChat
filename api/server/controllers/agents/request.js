const { logger, tenantStorage } = require('@librechat/data-schemas');
const { Constants, ViolationTypes } = require('librechat-data-provider');
const {
  sendEvent,
  analytics,
  toPendingSteer,
  getViolationInfo,
  buildMessageFiles,
  GenerationJobManager,
  decrementPendingRequest,
  isSteerPreemptSupported,
  buildRecoveredSteerPayload,
  sanitizeMessageForTransmit,
  checkAndIncrementPendingRequest,
} = require('@librechat/api');
const { disposeClient, clientRegistry, requestDataMap } = require('~/server/cleanup');
const { handleAbortError } = require('~/server/middleware');
const { logViolation } = require('~/cache');
const { saveMessage, getConvo } = require('~/models');
const {
  GENERATION_PROTOCOL_HEADER,
  negotiateNewGenerationProtocol,
  negotiateExistingGenerationProtocol,
} = require('./protocol');

/** Mirrors upstream's `CLIENT_REQUEST_ID_PATTERN` - reused for both
 * `clientRequestId` and `recoverySteerId`, which are both opaque stable ids
 * minted client-side (uuid or steer id). */
const CLIENT_REQUEST_ID_PATTERN = /^[A-Za-z0-9:_-]{1,128}$/;

/** Stamps every JSON response with the negotiated generation protocol, in both
 * the body (for clients that only inspect JSON) and the header (for clients
 * that need it before the body is parsed, e.g. to route a 503 retry). */
function sendGenerationJson(res, status, body, generationProtocolVersion) {
  res.set(GENERATION_PROTOCOL_HEADER, String(generationProtocolVersion));
  return res.status(status).json({ ...body, generationProtocolVersion });
}

function createCloseHandler(abortController) {
  return function (manual) {
    if (!manual) {
      logger.debug('[AgentController] Request closed');
    }
    if (!abortController) {
      return;
    } else if (abortController.signal.aborted) {
      return;
    } else if (abortController.requestCompleted) {
      return;
    }

    abortController.abort();
    logger.debug('[AgentController] Request aborted on close');
  };
}

function toValidISOString(value) {
  if (value == null) {
    return null;
  }

  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

async function resolveConversationCreatedAt({ userId, conversationId, isNewConvo }) {
  if (isNewConvo) {
    return { createdAt: new Date().toISOString(), conversation: undefined };
  }

  try {
    const conversation = await getConvo(userId, conversationId);
    return {
      conversation,
      createdAt: toValidISOString(conversation?.createdAt) ?? new Date().toISOString(),
    };
  } catch (error) {
    logger.warn('[AgentController] Failed to resolve conversation timestamp anchor', {
      conversationId,
      error: error?.message ?? error,
    });
    return { createdAt: new Date().toISOString(), conversation: undefined };
  }
}

async function attachConversationCreatedAt(req, { userId, conversationId, isNewConvo }) {
  req.body.conversationId = conversationId;
  const resolved = await resolveConversationCreatedAt({
    userId,
    conversationId,
    isNewConvo,
  });
  req.conversationCreatedAt = resolved.createdAt;
  if (!isNewConvo && resolved.conversation !== undefined) {
    req.resolvedConversation = resolved.conversation ?? null;
  }
}

/**
 * Resumable Agent Controller - Generation runs independently of HTTP connection.
 * Returns streamId immediately, client subscribes separately via SSE.
 */
const ResumableAgentController = async (req, res, next, initializeClient, addTitle) => {
  // Upper bound for this attempt: min(what the client advertises, what this server
  // instance currently supports). Re-negotiated against the job's own immutable
  // metadata once a job exists/is found (see below) - a job never changes protocol
  // mid-flight even if the server-wide capability changes under it.
  let generationProtocolVersion = negotiateNewGenerationProtocol(req, GenerationJobManager);
  const {
    text,
    isRegenerate,
    endpointOption,
    conversationId: reqConversationId,
    isContinued = false,
    editedContent = null,
    parentMessageId = null,
    overrideParentMessageId = null,
    responseMessageId: editedResponseMessageId = null,
  } = req.body;

  const userId = req.user.id;
  const tenantId = req.user.tenantId;

  // Idempotency: a lost/reset start-generation response makes the client re-POST the
  // identical payload, which would otherwise start a second fully-billed generation.
  // Validate the three client-supplied correlation fields up front, before the
  // concurrency check, so a malformed retry never consumes a pending-request slot.
  const clientRequestId = req.body?.clientRequestId;
  if (
    clientRequestId != null &&
    (typeof clientRequestId !== 'string' || !CLIENT_REQUEST_ID_PATTERN.test(clientRequestId))
  ) {
    return sendGenerationJson(
      res,
      400,
      {
        code: 'INVALID_CLIENT_REQUEST_ID',
        error: 'clientRequestId must be a 1-128 character identifier.',
      },
      generationProtocolVersion,
    );
  }

  const expectedPredecessorCreatedAt = req.body?.expectedPredecessorCreatedAt;
  if (
    expectedPredecessorCreatedAt != null &&
    (!Number.isSafeInteger(expectedPredecessorCreatedAt) || expectedPredecessorCreatedAt < 0)
  ) {
    return sendGenerationJson(
      res,
      400,
      {
        code: 'INVALID_GENERATION_PREDECESSOR',
        error: 'expectedPredecessorCreatedAt must be a non-negative safe integer.',
      },
      generationProtocolVersion,
    );
  }

  const recoverySteerId = req.body?.recoverySteerId;
  if (
    recoverySteerId != null &&
    (typeof recoverySteerId !== 'string' || !CLIENT_REQUEST_ID_PATTERN.test(recoverySteerId))
  ) {
    return sendGenerationJson(
      res,
      400,
      {
        code: 'INVALID_RECOVERY_REQUEST',
        error: 'recoverySteerId must be a 1-128 character identifier.',
      },
      generationProtocolVersion,
    );
  }
  if (recoverySteerId != null && req.body.overrideUserMessageId === recoverySteerId) {
    // BaseClient's processOverideIds() treats a bare id (no COMMON_DIVIDER) as
    // already-persisted and skips saving it. Appending the save-index-0
    // suffix makes the recovered turn's user message actually get saved, as
    // an idempotent upsert into the recovered steer's own row rather than a
    // fresh randomUUID row on every retry.
    req.body.overrideUserMessageId = `${recoverySteerId}${Constants.COMMON_DIVIDER}0`;
  }
  // Exact user-visible source proof checked inside GenerationJobManager's
  // atomic createJob, so the store only leases/consumes the parked item this
  // request actually reproduces.
  const recoveredSteerPayload =
    recoverySteerId != null ? buildRecoveredSteerPayload(text, req.body?.files) : undefined;

  const { allowed, pendingRequests, limit } = await checkAndIncrementPendingRequest(userId);
  if (!allowed) {
    const violationInfo = getViolationInfo(pendingRequests, limit);
    await logViolation(req, res, ViolationTypes.CONCURRENT, violationInfo, violationInfo.score);
    return sendGenerationJson(res, 429, violationInfo, generationProtocolVersion);
  }

  // Generate conversationId upfront if not provided - streamId === conversationId always
  // Treat "new" as a placeholder that needs a real UUID (frontend may send "new" for new convos)
  const isNewConvo = !reqConversationId || reqConversationId === 'new';
  const conversationId = isNewConvo ? crypto.randomUUID() : reqConversationId;
  const streamId = conversationId;
  req.body.conversationId = conversationId;

  // Only existing conversations get a deduped claim: streamId === conversationId is
  // stable across retries there, but a new conversation mints a fresh random streamId
  // per attempt (no upstream-style deterministic derivation from clientRequestId in
  // this fork), which would make a genuine retry's claim coordinates mismatch the
  // first attempt's and fail closed inside `claimGeneration`.
  let idempotencyClaimToken;
  if (clientRequestId && !isNewConvo) {
    try {
      const claim = await GenerationJobManager.claimGeneration(
        userId,
        clientRequestId,
        streamId,
        conversationId,
        generationProtocolVersion,
      );
      if (claim.claimed) {
        idempotencyClaimToken = claim.existing?.claimToken;
      } else if (claim.existing?.startedAt != null) {
        // Confirmed duplicate of an already-started generation: attach the
        // retry to that same stream/epoch instead of starting a second
        // billed run. A duplicate observed before the winner finishes
        // `createJob` (`startedAt` still null) falls through and starts a
        // normal, un-deduped job rather than risk a false short-circuit.
        logger.debug('[ResumableAgentController] Deduped retried start-generation request', {
          userId,
          clientRequestId,
          streamId: claim.existing.streamId,
        });
        await decrementPendingRequest(userId);
        // The original job is the protocol's source of truth; a stale/missing
        // job (already cleaned up) falls back to the conservative v1 floor
        // rather than trusting this retry's own advertised marker.
        const existingJob = await GenerationJobManager.getJob(claim.existing.streamId);
        generationProtocolVersion = negotiateExistingGenerationProtocol(req, existingJob);
        return sendGenerationJson(
          res,
          200,
          {
            streamId: claim.existing.streamId,
            conversationId: claim.existing.conversationId,
            generationCreatedAt: claim.existing.startedAt,
            status: 'started',
          },
          generationProtocolVersion,
        );
      }
    } catch (error) {
      logger.warn(
        '[ResumableAgentController] Generation idempotency claim failed; proceeding without dedup',
        { streamId, error: error?.message ?? error },
      );
    }
  }

  let client = null;
  let jobCreatedAt;

  try {
    logger.debug(`[ResumableAgentController] Creating job`, {
      streamId,
      conversationId,
      reqConversationId,
      userId,
    });

    const job = await GenerationJobManager.createJob(streamId, userId, conversationId, {
      initialMetadata: {
        endpoint: endpointOption.endpoint,
        generationProtocolVersion,
        // Persist the originating agent so steer-time ACL checks (steer.js's
        // createAgentAccessCheck) can authorize against the run's actual
        // identity instead of trusting the steer request body.
        agent_id: endpointOption.agent_id ?? req.body?.agent_id,
        // Recorded here because this process owns the generation: the steer
        // route may land on a different replica whose own SDK probe would
        // answer for the wrong process during a rolling deploy.
        preemptCapable: isSteerPreemptSupported(),
      },
      ...(idempotencyClaimToken && {
        idempotencyClientRequestId: clientRequestId,
        idempotencyClaimToken,
      }),
      ...(expectedPredecessorCreatedAt != null && { expectedPredecessorCreatedAt }),
      ...(recoverySteerId && { recoveredSteerId: recoverySteerId }),
      ...(recoveredSteerPayload && { recoveredSteerPayload }),
    });
    // The job's own immutable metadata is now the source of truth: this locks
    // the generation to the protocol it was created with for its whole
    // lifetime, even if a later request against the same job advertises a
    // different marker or the server-wide capability changes under it.
    generationProtocolVersion = negotiateExistingGenerationProtocol(req, job);
    jobCreatedAt = job.createdAt; // Capture creation time to detect job replacement
    req._resumableStreamId = streamId;

    let recoveredSteerCommitted = false;
    // Only consume the parked recovery source once the recovered turn's user
    // message is durably saved -- losing this call must never lose the only
    // durable copy of the user's recovered words, so it stays a no-op until
    // that persistence succeeds (see the call site below).
    const commitRecoveredSteer = async () => {
      if (!recoverySteerId || recoveredSteerCommitted) {
        return;
      }
      if (client?.skipSaveUserMessage) {
        throw new Error('Recovered steer cannot skip user message persistence');
      }
      const committed = await GenerationJobManager.steering.consumeRecovered(
        streamId,
        recoverySteerId,
        { userId, tenantId: req.user?.tenantId },
        jobCreatedAt,
      );
      if (!committed) {
        throw new Error('Recovered steer could not be committed after message persistence');
      }
      recoveredSteerCommitted = true;
    };

    // Send JSON response IMMEDIATELY so client can connect to SSE stream
    // This is critical: tool loading (MCP OAuth) may emit events that the client needs to receive
    sendGenerationJson(
      res,
      200,
      { streamId, conversationId, generationCreatedAt: jobCreatedAt, status: 'started' },
      generationProtocolVersion,
    );

    await attachConversationCreatedAt(req, { userId, conversationId, isNewConvo });

    // Note: We no longer use res.on('close') to abort since we send JSON immediately.
    // The response closes normally after res.json(), which is not an abort condition.
    // Abort handling is done through GenerationJobManager via the SSE stream connection.

    // Track if partial response was already saved to avoid duplicates
    let partialResponseSaved = false;

    /**
     * Listen for all subscribers leaving to save partial response.
     * This ensures the response is saved to DB even if all clients disconnect
     * while generation continues.
     *
     * Note: The messageId used here falls back to `${userMessage.messageId}_` if the
     * actual response messageId isn't available yet. The final response save will
     * overwrite this with the complete response using the same messageId pattern.
     */
    const saveDisconnectedResponse = async (aggregatedContent) => {
      if (partialResponseSaved || !aggregatedContent || aggregatedContent.length === 0) {
        return;
      }

      const resumeState = await GenerationJobManager.getResumeState(streamId);
      if (!resumeState?.userMessage) {
        logger.debug('[ResumableAgentController] No user message to save partial response for');
        return;
      }

      partialResponseSaved = true;
      const responseConversationId = resumeState.conversationId || conversationId;

      try {
        const partialMessage = {
          messageId: resumeState.responseMessageId || `${resumeState.userMessage.messageId}_`,
          conversationId: responseConversationId,
          parentMessageId: resumeState.userMessage.messageId,
          sender: client?.sender ?? 'AI',
          content: aggregatedContent,
          unfinished: true,
          error: false,
          isCreatedByUser: false,
          user: userId,
          endpoint: endpointOption.endpoint,
          model: endpointOption.modelOptions?.model || endpointOption.model_parameters?.model,
        };

        if (req.body?.agent_id) {
          partialMessage.agent_id = req.body.agent_id;
        }

        const savePartialMessage = () =>
          saveMessage(
            {
              userId,
              isTemporary: req?.body?.isTemporary,
              interfaceConfig: req?.config?.interfaceConfig,
            },
            partialMessage,
            {
              context: 'api/server/controllers/agents/request.js - partial response on disconnect',
            },
          );

        const savedPartialMessage = tenantId
          ? await tenantStorage.run({ tenantId, userId }, savePartialMessage)
          : await savePartialMessage();
        if (!savedPartialMessage) {
          throw new Error('Partial response could not be persisted after disconnect');
        }

        logger.debug(
          `[ResumableAgentController] Saved partial response for ${streamId}, content parts: ${aggregatedContent.length}`,
        );
      } catch (error) {
        logger.error('[ResumableAgentController] Error saving partial response:', error);
        // Reset flag so we can try again if subscribers reconnect and leave again
        partialResponseSaved = false;
      }
    };
    const pendingGuestSaves = new Set();
    let guestFinishing = false;
    const onSubscribersLeft = (content) => {
      if (guestFinishing) return;
      const saving = saveDisconnectedResponse(content);
      if (req.finishGuestRequest) {
        pendingGuestSaves.add(saving);
        saving.finally(() => pendingGuestSaves.delete(saving)).catch(() => {});
      }
      return saving;
    };
    job.emitter.on('allSubscribersLeft', onSubscribersLeft);
    const finishGuestSaves = async () => {
      guestFinishing = true;
      await Promise.allSettled([...pendingGuestSaves]);
    };
    if (req.finishGuestRequest) {
      const release = req.finishGuestRequest;
      req.finishGuestRequest = async () => {
        await finishGuestSaves();
        await release();
      };
    }

    /** @type {{ client: TAgentClient; userMCPAuthMap?: Record<string, Record<string, string>> }} */
    const result = await initializeClient({
      req,
      res,
      endpointOption,
      // Use the job's abort controller signal - allows abort via GenerationJobManager.abortJob()
      signal: job.abortController.signal,
    });

    if (job.abortController.signal.aborted) {
      const terminal = GenerationJobManager.completeJob(
        streamId,
        'Request aborted during initialization',
        req.finishGuestRequest ? jobCreatedAt : undefined,
      );
      if (req.finishGuestRequest) await terminal;
      await decrementPendingRequest(userId);
      return;
    }

    client = result.client;

    // Tag the client with THIS generation's identity so steer-time durability
    // (emitChunk's expectedCreatedAt, the store's atomic drain/arm guards) can
    // tell whether a newer request has since replaced this job on the same
    // conversationId before acting on it.
    client.jobCreatedAt = jobCreatedAt;

    if (client?.sender) {
      GenerationJobManager.updateMetadata(streamId, { sender: client.sender });
    }

    // Store reference to client's contentParts - graph will be set when run is created
    if (client?.contentParts) {
      GenerationJobManager.setContentParts(streamId, client.contentParts);
    }

    let userMessage;

    const getReqData = (data = {}) => {
      if (data.userMessage) {
        userMessage = data.userMessage;
      }
      if (req.finishGuestRequest && data.userMessagePromise) {
        pendingGuestSaves.add(data.userMessagePromise);
        data.userMessagePromise
          .finally(() => pendingGuestSaves.delete(data.userMessagePromise))
          .catch(() => {});
      }
      // conversationId is pre-generated, no need to update from callback
    };

    // Start background generation - readyPromise resolves immediately now
    // (sync mechanism handles late subscribers)
    const startGeneration = async () => {
      try {
        // Short timeout as safety net - promise should already be resolved
        await Promise.race([job.readyPromise, new Promise((resolve) => setTimeout(resolve, 100))]);
      } catch (waitError) {
        logger.warn(
          `[ResumableAgentController] Error waiting for subscriber: ${waitError.message}`,
        );
      }

      try {
        const onStart = (userMsg, respMsgId, _isNewConvo) => {
          userMessage = userMsg;

          // Store userMessage and responseMessageId upfront for resume capability
          GenerationJobManager.updateMetadata(streamId, {
            responseMessageId: respMsgId,
            userMessage: {
              messageId: userMsg.messageId,
              parentMessageId: userMsg.parentMessageId,
              conversationId: userMsg.conversationId,
              text: userMsg.text,
            },
          });

          GenerationJobManager.emitChunk(streamId, {
            created: true,
            message: userMessage,
            streamId,
          });
        };

        const messageOptions = {
          user: userId,
          onStart,
          getReqData,
          isContinued,
          isRegenerate,
          editedContent,
          conversationId,
          parentMessageId,
          abortController: job.abortController,
          overrideParentMessageId,
          isEdited: !!editedContent,
          userMCPAuthMap: result.userMCPAuthMap,
          responseMessageId: editedResponseMessageId,
          progressOptions: {
            res: {
              write: () => true,
              end: () => {},
              headersSent: false,
              writableEnded: false,
            },
          },
        };

        const response = await client.sendMessage(text, messageOptions);

        const messageId = response.messageId;
        const endpoint = endpointOption.endpoint;
        response.endpoint = endpoint;

        const databasePromise = response.databasePromise;
        delete response.databasePromise;

        const { conversation: convoData = {} } = await databasePromise;
        const conversation = { ...convoData };
        conversation.title =
          conversation && !conversation.title ? null : conversation?.title || 'New Chat';

        if (req.body.files && Array.isArray(client.options.attachments)) {
          const files = buildMessageFiles(req.body.files, client.options.attachments);
          if (files.length > 0) {
            userMessage.files = files;
          }
          delete userMessage.image_urls;
        }

        // Check abort state BEFORE calling completeJob (which triggers abort signal for cleanup)
        const wasAbortedBeforeComplete = job.abortController.signal.aborted;
        /** A turn sealed at an empty preempt boundary carries no usable answer,
         * so titling it would name the conversation after nothing and burn a
         * `gen_title` long-poll doing it. Optional chaining keeps this inert for
         * clients whose run never exposes the accessors. */
        const preemptStats = client?.run?.getPreemptStats?.();
        const preemptIncomplete =
          (preemptStats?.emptyBoundaries ?? 0) > 0 ||
          client?.run?.getHaltReason?.() === 'preempt_incomplete';
        const shouldGenerateTitle =
          addTitle &&
          parentMessageId === Constants.NO_PARENT &&
          isNewConvo &&
          !wasAbortedBeforeComplete &&
          !preemptIncomplete;

        // Save user message BEFORE sending final event to avoid race condition
        // where client refetch happens before database is updated
        const reqCtx = {
          userId: req?.user?.id,
          isTemporary: req?.body?.isTemporary,
          interfaceConfig: req?.config?.interfaceConfig,
        };

        if (req.finishGuestRequest) {
          await finishGuestSaves();
        }

        if (!client.skipSaveUserMessage) {
          if (!userMessage) {
            throw new Error('User message was unavailable before terminal persistence');
          }
          const savedUserMessage = await saveMessage(reqCtx, userMessage, {
            context: 'api/server/controllers/agents/request.js - resumable user message',
          });
          if (!savedUserMessage) {
            throw new Error('User message could not be persisted before terminal publication');
          }
        }
        await commitRecoveredSteer();

        // CRITICAL: Save response message BEFORE emitting final event.
        // This prevents race conditions where the client sends a follow-up message
        // before the response is saved to the database, causing orphaned parentMessageIds.
        if (
          req.finishGuestRequest ||
          (client.savedMessageIds && !client.savedMessageIds.has(messageId))
        ) {
          await saveMessage(
            reqCtx,
            { ...response, user: userId, unfinished: wasAbortedBeforeComplete },
            { context: 'api/server/controllers/agents/request.js - resumable response end' },
          );
        }

        // Atomically win terminal ownership for this exact job epoch and
        // collect any steer still queued when the run ended without ever
        // crossing a PostToolBatch/PreemptBoundary drain point. This replaces
        // the old getJob+compare check: claimTerminalJob fences on
        // jobCreatedAt itself and returns null for a replaced/stolen job.
        const terminalClaim = await GenerationJobManager.claimTerminalJob(
          streamId,
          wasAbortedBeforeComplete ? 'error' : 'complete',
          wasAbortedBeforeComplete ? 'Request aborted' : undefined,
          jobCreatedAt,
        );

        if (!terminalClaim) {
          logger.debug(`[ResumableAgentController] Skipping FINAL emit - job was replaced`, {
            streamId,
            originalCreatedAt: jobCreatedAt,
          });
          // Still decrement pending request since we incremented at start
          await decrementPendingRequest(userId);
          return;
        }

        const pendingSteers = terminalClaim.drainedSteers.map(toPendingSteer);

        if (!wasAbortedBeforeComplete) {
          const finalEvent = {
            final: true,
            conversation,
            title: conversation.title,
            requestMessage: sanitizeMessageForTransmit(userMessage),
            responseMessage: { ...response },
            ...(pendingSteers.length > 0 && { pendingSteers }),
          };

          logger.debug(`[ResumableAgentController] Emitting FINAL event`, {
            streamId,
            wasAbortedBeforeComplete,
            userMessageId: userMessage?.messageId,
            responseMessageId: response?.messageId,
            conversationId: conversation?.conversationId,
          });

          await GenerationJobManager.emitDone(streamId, finalEvent);
          await GenerationJobManager.finishTerminalJob(terminalClaim);
          await decrementPendingRequest(userId);
        } else {
          const finalEvent = {
            final: true,
            conversation,
            title: conversation.title,
            requestMessage: sanitizeMessageForTransmit(userMessage),
            responseMessage: { ...response, unfinished: true },
            ...(pendingSteers.length > 0 && { pendingSteers }),
          };

          logger.debug(`[ResumableAgentController] Emitting ABORTED FINAL event`, {
            streamId,
            wasAbortedBeforeComplete,
            userMessageId: userMessage?.messageId,
            responseMessageId: response?.messageId,
            conversationId: conversation?.conversationId,
          });

          await GenerationJobManager.emitDone(streamId, finalEvent);
          await GenerationJobManager.finishTerminalJob(terminalClaim);
          await decrementPendingRequest(userId);
        }

        if (shouldGenerateTitle) {
          const titleTask = addTitle(req, {
            text,
            response: { ...response },
            client,
          })
            .catch((err) => {
              logger.error('[ResumableAgentController] Error in title generation', err);
            })
            .finally(() => {
              if (client) {
                disposeClient(client);
              }
            });
          if (req.finishGuestRequest) {
            await titleTask;
          }
        } else {
          if (client) {
            disposeClient(client);
          }
        }
      } catch (error) {
        // Check if this was an abort (not a real error)
        const wasAborted = job.abortController.signal.aborted || error.message?.includes('abort');

        if (wasAborted) {
          logger.debug(`[ResumableAgentController] Generation aborted for ${streamId}`);
          // abortJob already handled emitDone and completeJob
        } else {
          logger.error(`[ResumableAgentController] Generation error for ${streamId}:`, error);
          await GenerationJobManager.emitError(streamId, error.message || 'Generation failed');
          const terminal = GenerationJobManager.completeJob(
            streamId,
            error.message,
            req.finishGuestRequest ? jobCreatedAt : undefined,
          );
          if (req.finishGuestRequest) await terminal;
        }

        await decrementPendingRequest(userId);

        if (client) {
          disposeClient(client);
        }

        // Don't continue to title generation after error/abort
        return;
      }
    };

    // Start generation and handle any unhandled errors
    const generation = startGeneration().catch(async (err) => {
      logger.error(
        `[ResumableAgentController] Unhandled error in background generation: ${err.message}`,
      );
      const terminal = GenerationJobManager.completeJob(
        streamId,
        err.message,
        req.finishGuestRequest ? jobCreatedAt : undefined,
      );
      if (req.finishGuestRequest) await terminal;
      await decrementPendingRequest(userId);
    });
    if (req.finishGuestRequest) {
      req.guestBackgroundPending = true;
      generation
        .finally(() => req.finishGuestRequest())
        .catch((error) => {
          logger.error('[guest generation] Release failed:', error);
        });
    }
  } catch (error) {
    logger.error('[ResumableAgentController] Initialization error:', error);
    if (!res.headersSent) {
      if (error?.code === 'GENERATION_PREDECESSOR_MISMATCH') {
        // expectedPredecessorCreatedAt no longer matches the stream's current
        // generation. Report the observed state so the client can retarget
        // its queued follow-up at the actual current/replacement generation
        // instead of silently dropping it (see useResumableSSE.ts's
        // predecessor-mismatch handling, already implemented and tested).
        const currentJob = error.currentJob;
        sendGenerationJson(
          res,
          409,
          {
            status: 'predecessor_mismatch',
            code: 'GENERATION_PREDECESSOR_MISMATCH',
            error: 'A newer generation became current before this request could start.',
            streamId,
            conversationId: currentJob?.conversationId ?? conversationId,
            generationCreatedAt: currentJob?.createdAt,
            active: currentJob?.active === true,
          },
          generationProtocolVersion,
        );
      } else {
        sendGenerationJson(
          res,
          500,
          { error: error.message || 'Failed to start generation' },
          generationProtocolVersion,
        );
      }
    } else {
      // JSON already sent, emit error to stream so client can receive it
      await GenerationJobManager.emitError(streamId, error.message || 'Failed to start generation');
    }
    if (req.finishGuestRequest) {
      if (jobCreatedAt != null) {
        await GenerationJobManager.completeJob(streamId, error.message, jobCreatedAt);
      }
    } else {
      GenerationJobManager.completeJob(streamId, error.message);
    }
    await decrementPendingRequest(userId);
    if (client) {
      disposeClient(client);
    }
  }
};

/**
 * Agent Controller - Routes to ResumableAgentController for all requests.
 * The legacy non-resumable path is kept below but no longer used by default.
 */
const AgentController = async (req, res, next, initializeClient, addTitle) => {
  if (req.finishGuestRequest) {
    req.guestGenerationStarted = true;
  }
  try {
    return await ResumableAgentController(req, res, next, initializeClient, addTitle);
  } finally {
    if (req.finishGuestRequest && !req.guestBackgroundPending) {
      await req.finishGuestRequest();
    }
  }
};

/**
 * Legacy Non-resumable Agent Controller - Uses GenerationJobManager for abort handling.
 * Response is streamed directly to client via res, but abort state is managed centrally.
 * @deprecated Use ResumableAgentController instead
 */
const _LegacyAgentController = async (req, res, next, initializeClient, addTitle) => {
  const {
    text,
    isRegenerate,
    endpointOption,
    conversationId: reqConversationId,
    isContinued = false,
    editedContent = null,
    parentMessageId = null,
    overrideParentMessageId = null,
    responseMessageId: editedResponseMessageId = null,
  } = req.body;

  // Generate conversationId upfront if not provided - streamId === conversationId always
  // Treat "new" as a placeholder that needs a real UUID (frontend may send "new" for new convos)
  const isNewConvo = !reqConversationId || reqConversationId === 'new';
  const conversationId = isNewConvo ? crypto.randomUUID() : reqConversationId;
  const streamId = conversationId;

  let userMessage;
  let userMessageId;
  let responseMessageId;
  let client = null;
  let cleanupHandlers = [];

  // Match the same logic used for conversationId generation above
  const userId = req.user.id;

  await attachConversationCreatedAt(req, { userId, conversationId, isNewConvo });

  // Create handler to avoid capturing the entire parent scope
  let getReqData = (data = {}) => {
    for (let key in data) {
      if (key === 'userMessage') {
        userMessage = data[key];
        userMessageId = data[key].messageId;
      } else if (key === 'responseMessageId') {
        responseMessageId = data[key];
      } else if (key === 'promptTokens') {
        // Update job metadata with prompt tokens for abort handling
        GenerationJobManager.updateMetadata(streamId, { promptTokens: data[key] });
      } else if (key === 'sender') {
        GenerationJobManager.updateMetadata(streamId, { sender: data[key] });
      }
      // conversationId is pre-generated, no need to update from callback
    }
  };

  // Create a function to handle final cleanup
  const performCleanup = async () => {
    logger.debug('[AgentController] Performing cleanup');
    if (Array.isArray(cleanupHandlers)) {
      for (const handler of cleanupHandlers) {
        try {
          if (typeof handler === 'function') {
            handler();
          }
        } catch (e) {
          logger.error('[AgentController] Error in cleanup handler', e);
        }
      }
    }

    // Complete the job in GenerationJobManager
    if (streamId) {
      logger.debug('[AgentController] Completing job in GenerationJobManager');
      await GenerationJobManager.completeJob(streamId);
    }

    // Dispose client properly
    if (client) {
      disposeClient(client);
    }

    // Clear all references
    client = null;
    getReqData = null;
    userMessage = null;
    cleanupHandlers = null;

    // Clear request data map
    if (requestDataMap.has(req)) {
      requestDataMap.delete(req);
    }
    logger.debug('[AgentController] Cleanup completed');
  };

  try {
    let prelimAbortController = new AbortController();
    const prelimCloseHandler = createCloseHandler(prelimAbortController);
    res.on('close', prelimCloseHandler);
    const removePrelimHandler = (manual) => {
      try {
        prelimCloseHandler(manual);
        res.removeListener('close', prelimCloseHandler);
      } catch (e) {
        logger.error('[AgentController] Error removing close listener', e);
      }
    };
    cleanupHandlers.push(removePrelimHandler);

    /** @type {{ client: TAgentClient; userMCPAuthMap?: Record<string, Record<string, string>> }} */
    const result = await initializeClient({
      req,
      res,
      endpointOption,
      signal: prelimAbortController.signal,
    });

    if (prelimAbortController.signal?.aborted) {
      prelimAbortController = null;
      throw new Error('Request was aborted before initialization could complete');
    } else {
      prelimAbortController = null;
      removePrelimHandler(true);
      cleanupHandlers.pop();
    }
    client = result.client;

    // Register client with finalization registry if available
    if (clientRegistry) {
      clientRegistry.register(client, { userId }, client);
    }

    // Store request data in WeakMap keyed by req object
    requestDataMap.set(req, { client });

    // Create job in GenerationJobManager for abort handling
    // streamId === conversationId (pre-generated above)
    const job = await GenerationJobManager.createJob(streamId, userId, conversationId, {
      initialMetadata: {
        endpoint: endpointOption.endpoint,
        agent_id: endpointOption.agent_id ?? req.body?.agent_id,
        preemptCapable: isSteerPreemptSupported(),
      },
    });

    // Store endpoint metadata for abort handling
    GenerationJobManager.updateMetadata(streamId, {
      endpoint: endpointOption.endpoint,
      iconURL: endpointOption.iconURL,
      model: endpointOption.modelOptions?.model || endpointOption.model_parameters?.model,
      sender: client?.sender,
    });

    // Store content parts reference for abort
    if (client?.contentParts) {
      GenerationJobManager.setContentParts(streamId, client.contentParts);
    }

    const closeHandler = createCloseHandler(job.abortController);
    res.on('close', closeHandler);
    cleanupHandlers.push(() => {
      try {
        res.removeListener('close', closeHandler);
      } catch (e) {
        logger.error('[AgentController] Error removing close listener', e);
      }
    });

    /**
     * onStart callback - stores user message and response ID for abort handling
     */
    const onStart = (userMsg, respMsgId, _isNewConvo) => {
      sendEvent(res, { message: userMsg, created: true });
      userMessage = userMsg;
      userMessageId = userMsg.messageId;
      responseMessageId = respMsgId;

      // Store metadata for abort handling (conversationId is pre-generated)
      GenerationJobManager.updateMetadata(streamId, {
        responseMessageId: respMsgId,
        userMessage: {
          messageId: userMsg.messageId,
          parentMessageId: userMsg.parentMessageId,
          conversationId,
          text: userMsg.text,
        },
      });
    };

    const messageOptions = {
      user: userId,
      onStart,
      getReqData,
      isContinued,
      isRegenerate,
      editedContent,
      conversationId,
      parentMessageId,
      abortController: job.abortController,
      overrideParentMessageId,
      isEdited: !!editedContent,
      userMCPAuthMap: result.userMCPAuthMap,
      responseMessageId: editedResponseMessageId,
      progressOptions: {
        res,
      },
    };

    let response = await client.sendMessage(text, messageOptions);

    // Extract what we need and immediately break reference
    const messageId = response.messageId;
    const endpoint = endpointOption.endpoint;
    response.endpoint = endpoint;

    // Store database promise locally
    const databasePromise = response.databasePromise;
    delete response.databasePromise;

    // Resolve database-related data
    const { conversation: convoData = {} } = await databasePromise;
    const conversation = { ...convoData };
    conversation.title =
      conversation && !conversation.title ? null : conversation?.title || 'New Chat';

    if (req.body.files && Array.isArray(client.options.attachments)) {
      const files = buildMessageFiles(req.body.files, client.options.attachments);
      if (files.length > 0) {
        userMessage.files = files;
      }
      delete userMessage.image_urls;
    }

    // Only send if not aborted
    if (!job.abortController.signal.aborted) {
      // Create a new response object with minimal copies
      const finalResponse = { ...response };

      sendEvent(res, {
        final: true,
        conversation,
        title: conversation.title,
        requestMessage: sanitizeMessageForTransmit(userMessage),
        responseMessage: finalResponse,
      });
      res.end();

      /**
       * After `res.end()` — the user already has their answer, so nothing here
       * can slow their request down. Fired once per user-visible turn, not from
       * `recordCollectedUsage`, which runs once per model group (message,
       * summarization, subagent) and would count one turn several times.
       *
       * `is_new_conversation` rather than the spec's `is_first_message`:
       * knowing whether this was the user's *first ever* message needs a
       * database lookup on the message path, and the same question is answered
       * for free by a PostHog funnel from `signup_completed` to `message_sent`
       * — which also yields time-to-activation, which the property would not.
       */
      analytics.messageSent(String(userId), {
        model: client.modelOptions?.model ?? client.model,
        plan: client.planCode,
        endpoint: client.options?.endpoint,
        is_new_conversation: parentMessageId === Constants.NO_PARENT,
      });

      // Save the message if needed
      if (client.savedMessageIds && !client.savedMessageIds.has(messageId)) {
        await saveMessage(
          {
            userId: req?.user?.id,
            isTemporary: req?.body?.isTemporary,
            interfaceConfig: req?.config?.interfaceConfig,
          },
          { ...finalResponse, user: userId },
          { context: 'api/server/controllers/agents/request.js - response end' },
        );
      }
    }
    // Edge case: sendMessage completed but abort happened during sendCompletion
    // We need to ensure a final event is sent
    else if (!res.headersSent && !res.finished) {
      logger.debug(
        '[AgentController] Handling edge case: `sendMessage` completed but aborted during `sendCompletion`',
      );

      const finalResponse = { ...response };
      finalResponse.error = true;

      sendEvent(res, {
        final: true,
        conversation,
        title: conversation.title,
        requestMessage: sanitizeMessageForTransmit(userMessage),
        responseMessage: finalResponse,
        error: { message: 'Request was aborted during completion' },
      });
      res.end();
    }

    // Save user message if needed
    if (!client.skipSaveUserMessage) {
      await saveMessage(
        {
          userId: req?.user?.id,
          isTemporary: req?.body?.isTemporary,
          interfaceConfig: req?.config?.interfaceConfig,
        },
        userMessage,
        { context: "api/server/controllers/agents/request.js - don't skip saving user message" },
      );
    }

    // Add title if needed - extract minimal data
    if (addTitle && parentMessageId === Constants.NO_PARENT && isNewConvo) {
      addTitle(req, {
        text,
        response: { ...response },
        client,
      })
        .then(() => {
          logger.debug('[AgentController] Title generation started');
        })
        .catch((err) => {
          logger.error('[AgentController] Error in title generation', err);
        })
        .finally(() => {
          logger.debug('[AgentController] Title generation completed');
          performCleanup();
        });
    } else {
      performCleanup();
    }
  } catch (error) {
    // Handle error without capturing much scope
    handleAbortError(res, req, error, {
      conversationId,
      sender: client?.sender,
      messageId: responseMessageId,
      parentMessageId: overrideParentMessageId ?? userMessageId ?? parentMessageId,
      userMessageId,
    })
      .catch((err) => {
        logger.error('[api/server/controllers/agents/request] Error in `handleAbortError`', err);
      })
      .finally(() => {
        performCleanup();
      });
  }
};

module.exports = AgentController;
