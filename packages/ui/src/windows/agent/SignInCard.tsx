import { LogIn } from "lucide-react";
import { Button } from "../../design/Button";

export function SignInCard({ name, signedIn, disabled, onSignIn, onRetry }: {
  name: string;
  signedIn: boolean;
  disabled: boolean;
  onSignIn?(): void;
  onRetry?(): void;
}) {
  return (
    <div className="agent-failure agent-sign-in-card">
      <LogIn size={15} aria-hidden="true" />
      <p role="status">{signedIn ? `Signed in to ${name}` : onSignIn ? `Sign in to ${name}` : `Sign in to ${name} on the host running this session.`}</p>
      {!signedIn && onSignIn
        ? <Button variant="primary" shape="pill" disabled={disabled} onClick={onSignIn}>Sign in</Button>
        : onRetry && <Button variant="primary" disabled={disabled} onClick={onRetry}>Retry prompt</Button>}
    </div>
  );
}
