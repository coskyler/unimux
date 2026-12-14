import { PopupList } from "./PopupList";

export function PopupActions({ actions, onDismiss, onSelect }: {
  actions: ReadonlyArray<{ label: string; run(): void }>;
  onDismiss(): void;
  onSelect(): void;
}) {
  return <PopupList items={actions.map(({ label }, index) => ({ id: String(index), name: label }))}
    onDismiss={onDismiss} onPick={id => {
      actions[Number(id)]!.run();
      onSelect();
    }}/>;
}
