import { useId, type ReactNode } from "react";

type Content = { title: string; children: ReactNode };

export function SettingsPage({title, children}: Content) {
  const id = useId();
  return <section className="settings-page scroll-y" aria-labelledby={id}>
    <h1 id={id}>{title}</h1>
    {children}
  </section>;
}

export function SettingsSection({title, children}: Content) {
  const id = useId();
  return <section className="settings-section" aria-labelledby={id}>
    <h2 id={id}>{title}</h2>
    {children}
  </section>;
}

export function SettingsGroup({children}: {children: ReactNode}) {
  return <div className="settings-list">{children}</div>;
}

export function SettingsRow({label, description, children, field = false}: {
  label: ReactNode; description?: ReactNode; children: ReactNode; field?: boolean;
}) {
  const Row = field ? "label" : "div";
  return <Row className="settings-row">
    <span className="settings-key">{label}{description && <span className="settings-description">{description}</span>}</span>
    {children}
  </Row>;
}
