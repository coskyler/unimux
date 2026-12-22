import ChevronRight from "lucide-react/icons/chevron-right";
import { useEffect, useId, useState, type ReactNode } from "react";
import { Button } from "../design/Button";

type Content = { title: string; children: ReactNode };

export function SettingsLoading({ children = "Loading…" }: { children?: ReactNode }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 250);
    return () => clearTimeout(timer);
  }, []);
  return slow ? <span className="settings-loading" role="status">{children}</span> : null;
}

export function SettingsPage({title, children}: Content) {
  const id = useId();
  return <section className="settings-page scroll-y" aria-labelledby={id}>
    <h1 id={id}>{title}</h1>
    {children}
  </section>;
}

export function SettingsSection({title, description, action, children}: Content & { description?: ReactNode; action?: ReactNode }) {
  const id = useId();
  const descriptionId = description ? id + "-description" : undefined;
  return <section className="settings-section" aria-labelledby={id} aria-describedby={descriptionId}>
    <header className="settings-section-heading">
      <h2 id={id}>{title}</h2>
      {action}
    </header>
    {description && <p id={descriptionId} className="settings-section-description">{description}</p>}
    {children}
  </section>;
}

export function SettingsGroup({children}: {children: ReactNode}) {
  return <div className="settings-list">{children}</div>;
}

export function SettingsRow({label, icon, description, actions, children, field = false}: {
  label: ReactNode; icon?: ReactNode; description?: ReactNode; actions?: ReactNode; children: ReactNode; field?: boolean;
}) {
  const Row = field ? "label" : "div";
  return <Row className="settings-row">
    <span className="settings-key">
      {icon ? <span className="settings-row-label">{icon}{label}</span> : label}
      {description && <span className="settings-description">{description}</span>}
    </span>
    {actions && <div className="settings-row-actions">{actions}</div>}
    {children}
  </Row>;
}

export function SettingsDisclosure({label, triggerLabel, groupLabel, summary, control, action, children}: {
  label: ReactNode;
  triggerLabel?: string;
  groupLabel: string;
  summary?: ReactNode;
  control?: ReactNode;
  action?: { label: ReactNode; onClick(): void; disabled?: boolean };
  children: ReactNode;
}) {
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  return <>
    <SettingsRow label={
      <Button className="settings-disclosure" variant="ghost" aria-label={triggerLabel}
        aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(value => !value)}>
        <ChevronRight className="settings-disclosure-chevron" size={14} aria-hidden="true" />
        {label}
        {summary != null && <span className="settings-disclosure-summary">{summary}</span>}
      </Button>}>
      {control}
    </SettingsRow>
    <div id={id} className="settings-disclosure-body" role="group" aria-label={groupLabel} hidden={!expanded}>
      {expanded && <>
        {children}
        {action && <Button className="settings-row-label settings-disclosure-action" variant="ghost"
          disabled={action.disabled} onClick={action.onClick}>{action.label}</Button>}
      </>}
    </div>
  </>;
}
