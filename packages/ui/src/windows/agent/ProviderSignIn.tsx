import type { ProviderAuthState } from "@unimux/agent-protocol";
import { ExternalLink, LogIn } from "lucide-react";
import { useEffect, useId, useState, type RefObject } from "react";
import { errorText } from "../../agentClient/client";
import { Button } from "../../design/Button";
import { Dialog } from "../../design/Dialog";
import { Input } from "../../design/Input";

const SIGN_IN_DETAILS_DELAY_MS = 1000;

export function SignInCard({ name, signedIn, disabled, onSignIn, onRetry }: {
  name: string;
  signedIn: boolean;
  disabled: boolean;
  onSignIn(): void;
  onRetry?(): void;
}) {
  return (
    <div className="agent-failure agent-sign-in-card">
      <LogIn size={15} aria-hidden="true" />
      <p role="status">{signedIn ? `Signed in to ${name}` : `Sign in to ${name}`}</p>
      {signedIn
        ? onRetry && <Button variant="primary" disabled={disabled} onClick={onRetry}>Retry prompt</Button>
        : <Button variant="primary" shape="pill" disabled={disabled} onClick={onSignIn}>Sign in</Button>}
    </div>
  );
}

export function ProviderSignInDialog({ name, state, online, onDismiss, onStart, onOpenPage, onCode, focusFallback }: {
  name: string;
  state?: ProviderAuthState;
  online: boolean;
  onDismiss(): void;
  onStart(): void;
  onOpenPage(url: string): Promise<void>;
  onCode(code: string): Promise<void>;
  focusFallback: RefObject<HTMLElement | null>;
}) {
  const formId = useId();
  const [code, setCode] = useState("");
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const [detailsReady, setDetailsReady] = useState(false);
  const signingIn = state?.status === "signing_in";
  const browserUrl = signingIn ? state.browserUrl : undefined;
  const acceptsCode = signingIn && state.acceptsCode === true;
  const hasDetails = !!browserUrl || acceptsCode;
  const showDetails = hasDetails && detailsReady;
  const showBrowser = showDetails && !!browserUrl;
  const showCode = showDetails && acceptsCode;
  const canVerify = showCode && online && !submitting && !!code.trim();

  useEffect(() => {
    if (!hasDetails) {
      setDetailsReady(false);
      return;
    }
    const timer = window.setTimeout(() => setDetailsReady(true), SIGN_IN_DETAILS_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [hasDetails]);

  async function verify() {
    if (!canVerify) return;
    setSubmitting(true);
    setError(undefined);
    try {
      await onCode(code.trim());
      setCode("");
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSubmitting(false);
    }
  }

  async function openBrowser() {
    if (!showBrowser || !browserUrl) return;
    setError(undefined);
    try {
      await onOpenPage(browserUrl);
    } catch {
      setError("Could not open the sign-in page in your browser.");
    }
  }

  const failure = state?.status === "failed" ? state.message : error;
  return (
    <Dialog title={`Sign in to ${name}`} titleAlign="center"
      onDismiss={onDismiss} focusFallback={focusFallback}
      leadingAction={signingIn && (
        <Button className="agent-sign-in-action" data-pending={!showBrowser} variant="ghost"
          disabled={!showBrowser} onClick={() => void openBrowser()}>
          Open sign-in page <ExternalLink size={12} aria-hidden="true" />
        </Button>
      )}
      actions={signingIn ? (
        <Button className="agent-sign-in-action" data-pending={!showCode}
          variant="primary" type="submit" form={formId} disabled={!canVerify}>
          {submitting ? "Verifying…" : "Verify"}
        </Button>
      ) : <Button variant="primary" disabled={!online} onClick={onStart}>Try again</Button>}>
      {signingIn && (
        <div className="agent-sign-in-content">
          <form id={formId} className="agent-sign-in-code" data-pending={!showCode} onSubmit={(event) => {
            event.preventDefault();
            void verify();
          }}>
            <label>
              Verification code
              <Input type="password" value={code} maxLength={2048}
                onChange={(event) => setCode(event.currentTarget.value)}
                autoComplete="off" disabled={!showCode || !online || submitting} />
            </label>
            <p>Enter the code if your browser shows one.</p>
          </form>
          {!showDetails && online && (
            <div className="agent-sign-in-wave" role="status" aria-label="Preparing sign-in">
              <span /><span /><span /><span /><span />
            </div>
          )}
        </div>
      )}
      {!online && <p role="status">Waiting for the agent daemon to reconnect…</p>}
      {failure && <p role="alert">{failure}</p>}
    </Dialog>
  );
}
