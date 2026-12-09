import React, { forwardRef, useImperativeHandle, useLayoutEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { IconClose } from '../icons/DojoIcons';

type ModalHandlers = Pick<ModalProps, 'onDismiss' | 'onSubmit'>;
const modalHandlers = new WeakMap<HTMLDialogElement, React.MutableRefObject<ModalHandlers>>();
let boundaryUsers = 0;

function onModalKey(event: KeyboardEvent) {
  const dialog = document.activeElement?.closest<HTMLDialogElement>('dialog.dojo-modal[open]');
  if (!dialog) return;
  // Block editor/viewport shortcuts, but retain native text editing and Tab navigation.
  event.stopImmediatePropagation();
  if (event.isComposing || event.keyCode === 229) return;
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button');
  if (button && (event.key === 'Enter' || event.key === ' ')) {
    event.preventDefault();
    if ((event.key === 'Enter' && event.type === 'keydown') ||
      (event.key === ' ' && event.type === 'keyup')) button.click();
    return;
  }
  if (event.type === 'keyup') return;
  const handlers = modalHandlers.get(dialog)?.current;
  if (event.key === 'Escape') {
    event.preventDefault();
    handlers?.onDismiss?.();
  } else if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
    const target = event.target as HTMLElement;
    if (target.closest('textarea, [contenteditable="true"]')) return;
    event.preventDefault();
    handlers?.onSubmit?.();
  }
}

/** Install before editor effects, so their window-capture shortcuts cannot consume modal input. */
export function useModalKeyboardBoundary() {
  useLayoutEffect(() => {
    if (boundaryUsers++ === 0) {
      window.addEventListener('keydown', onModalKey, true);
      window.addEventListener('keyup', onModalKey, true);
    }
    return () => {
      if (--boundaryUsers === 0) {
        window.removeEventListener('keydown', onModalKey, true);
        window.removeEventListener('keyup', onModalKey, true);
      }
    };
  }, []);
}

export interface ModalProps {
  title: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
  open?: boolean;
  onDismiss?: () => void;
  onSubmit?: () => void;
}

/** Styled in-app modal. Native dialog supplies top-layer, inert background and focus trapping. */
export const Modal = forwardRef<HTMLDialogElement, ModalProps>(function Modal(
  { title, children, footer, open, onDismiss, onSubmit }, forwardedRef,
) {
  useModalKeyboardBoundary();
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const bodyId = useId();
  const handlers = useRef({ onDismiss, onSubmit });
  handlers.current = { onDismiss, onSubmit };
  useImperativeHandle(forwardedRef, () => ref.current!, []);

  useLayoutEffect(() => {
    const dialog = ref.current!;
    if (open === true && !dialog.open) {
      dialog.showModal();
      // React's autoFocus runs while the dialog is still hidden; focus after showModal.
      const initialFocus = dialog.querySelector<HTMLElement>('[data-modal-autofocus]');
      initialFocus?.focus();
      if (initialFocus instanceof HTMLInputElement) initialFocus.select();
    } else if (open === false && dialog.open) dialog.close();
  }, [open]);

  useLayoutEffect(() => {
    const dialog = ref.current!;
    modalHandlers.set(dialog, handlers);
    return () => {
      modalHandlers.delete(dialog);
      dialog.close();
    };
  }, []);

  return createPortal(
    <dialog
      ref={ref}
      className="dojo-modal"
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      onCancel={(event) => { event.preventDefault(); onDismiss?.(); }}
    >
      <header className="dojo-modal-header">
        <h2 id={titleId}>{title}</h2>
        {onDismiss && (
          <button type="button" className="dojo-icon-btn" aria-label="Close dialog" onClick={onDismiss}>
            <IconClose size={14} />
          </button>
        )}
      </header>
      <div id={bodyId} className="dojo-modal-body">{children}</div>
      {footer && <footer className="dojo-modal-footer">{footer}</footer>}
    </dialog>,
    document.body,
  );
});
