import { useRecoilState } from 'recoil';
import { useLocation, useNavigate } from 'react-router-dom';
import { Button, Dialog, DialogContent, DialogHeader, DialogTitle } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { SESSION_KEY } from '~/utils';
import store from '~/store';

export default function GuestUpgradeModal() {
  const [open, setOpen] = useRecoilState(store.guestUpgradeModalOpen);
  const location = useLocation();
  const navigate = useNavigate();
  const localize = useLocalize();

  const login = () => {
    sessionStorage.setItem(SESSION_KEY, `${location.pathname}${location.search}`);
    setOpen(false);
    navigate('/login');
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-w-md" showCloseButton={true}>
        <DialogHeader>
          <DialogTitle>{localize('com_ui_guest_trial_complete')}</DialogTitle>
        </DialogHeader>
        <p className="text-sm text-text-secondary">{localize('com_ui_guest_login_continue')}</p>
        <Button onClick={login}>{localize('com_auth_login')}</Button>
      </DialogContent>
    </Dialog>
  );
}
