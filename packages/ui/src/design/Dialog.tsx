import { useLayoutEffect, useRef, type ReactNode } from "react";

export function Dialog({ children, labelledBy, onDismiss }: {
  children: ReactNode;
  labelledBy: string;
  onDismiss(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => { dialog.current?.showModal(); }, []);

  return (
    <dialog ref={dialog} className="dialog" aria-labelledby={labelledBy} onCancel={onDismiss} onClose={onDismiss}>
      {children}
    </dialog>
  );
}
