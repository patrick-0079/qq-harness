import { useEffect, useRef, type ReactNode } from 'react';

export function Dialog({
  id,
  open = true,
  busy = false,
  title,
  caption,
  close,
  children,
}: {
  id: 'create' | 'detail';
  open?: boolean;
  busy?: boolean;
  title: string;
  caption: string;
  close: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      id={id + '-dialog'}
      className={id === 'create' ? 'form-dialog' : 'detail-dialog'}
      aria-labelledby={id + '-title'}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) close();
      }}
    >
      <div className="dialog-heading">
        <div>
          <p className="eyebrow">{caption}</p>
          <h2 id={id + '-title'}>{title}</h2>
        </div>
        <button
          type="button"
          className="icon-button"
          data-close={id + '-dialog'}
          aria-label="关闭"
          disabled={busy}
          onClick={close}
        >
          ×
        </button>
      </div>
      {children}
    </dialog>
  );
}
