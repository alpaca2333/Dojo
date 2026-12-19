import React, { forwardRef, useImperativeHandle, useLayoutEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { IconClose } from '../icons/DojoIcons';

type ModalHandlers = Pick<ModalProps, 'onDismiss' | 'onSubmit'>;
const modalHandlers = new WeakMap<HTMLDialogElement, React.MutableRefObject<ModalHandlers>>();
const openModalStack: HTMLDialogElement[] = [];
let boundaryUsers = 0;

function pushOpenModal(dialog: HTMLDialogElement) {
  const idx = openModalStack.indexOf(dialog);
  if (idx !== -1) openModalStack.splice(idx, 1);
  openModalStack.push(dialog);
}

function removeOpenModal(dialog: HTMLDialogElement) {
  const idx = openModalStack.indexOf(dialog);
  if (idx !== -1) openModalStack.splice(idx, 1);
}

function getActiveModal(): HTMLDialogElement | null {
  const focused = document.activeElement?.closest<HTMLDialogElement>('dialog.dojo-modal[open]');
  if (focused) return focused;
  for (let i = openModalStack.length - 1; i >= 0; i--) {
    const candidate = openModalStack[i];
    if (candidate.isConnected && candidate.open) return candidate;
    openModalStack.splice(i, 1);
  }
  const openDialogs = document.querySelectorAll<HTMLDialogElement>('dialog.dojo-modal[open]');
  return openDialogs.length > 0 ? openDialogs[openDialogs.length - 1] : null;
}

function onModalKey(event: KeyboardEvent) {
  const dialog = getActiveModal();
  if (!dialog) return;
  // Block editor/viewport shortcuts, but retain native text editing and Tab navigation.
  event.stopImmediatePropagation();
  if (event.isComposing || event.keyCode === 229) return;
  const targetEl = event.target instanceof Element ? event.target : null;
  const button = targetEl?.closest<HTMLButtonElement>('button') ?? null;
  if (button && dialog.contains(button) && (event.key === 'Enter' || event.key === ' ')) {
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
    if (targetEl?.closest('textarea, [contenteditable="true"]')) return;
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
  className?: string;
  bodyClassName?: string;
  headerExtra?: React.ReactNode;
  open?: boolean;
  onDismiss?: () => void;
  onSubmit?: () => void;
}

/** Styled in-app modal. Native dialog supplies top-layer, inert background and focus trapping. */
export const Modal = forwardRef<HTMLDialogElement, ModalProps>(function Modal(
  { title, children, footer, className, bodyClassName, headerExtra, open, onDismiss, onSubmit }, forwardedRef,
) {
  useModalKeyboardBoundary();
  const ref = useRef<HTMLDialogElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const pointerDownOnBackdropRef = useRef(false);
  const titleId = useId();
  const bodyId = useId();
  const handlers = useRef({ onDismiss, onSubmit });
  handlers.current = { onDismiss, onSubmit };
  useImperativeHandle(forwardedRef, () => ref.current!, []);

  const restorePreviousFocus = () => {
    const prev = previousFocusRef.current;
    previousFocusRef.current = null;
    if (prev && prev.isConnected && !prev.closest('dialog.dojo-modal')) {
      prev.focus({ preventScroll: true });
    }
  };

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open === true && !dialog.open) {
      previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      pointerDownOnBackdropRef.current = false;
      dialog.showModal();
      pushOpenModal(dialog);
      // React's autoFocus runs while the dialog is still hidden; focus after showModal.
      const initialFocus = dialog.querySelector<HTMLElement>('[data-modal-autofocus]');
      if (initialFocus) {
        initialFocus.focus();
        if (initialFocus instanceof HTMLInputElement || initialFocus instanceof HTMLTextAreaElement) {
          initialFocus.select();
        }
      }
    } else if (open === false && dialog.open) {
      removeOpenModal(dialog);
      dialog.close();
      restorePreviousFocus();
    }
  }, [open]);

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    modalHandlers.set(dialog, handlers);
    const onClose = () => {
      if (!dialog.open) removeOpenModal(dialog);
      pointerDownOnBackdropRef.current = false;
    };
    dialog.addEventListener('close', onClose);
    return () => {
      dialog.removeEventListener('close', onClose);
      modalHandlers.delete(dialog);
      removeOpenModal(dialog);
      const wasOpen = dialog.open;
      if (wasOpen) dialog.close();
      if (wasOpen) restorePreviousFocus();
    };
  }, []);

  return createPortal(
    <dialog
      ref={ref}
      className={className ? `dojo-modal ${className}` : 'dojo-modal'}
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      onCancel={(event) => { event.preventDefault(); onDismiss?.(); }}
      onPointerDown={(event) => {
        pointerDownOnBackdropRef.current = event.target === ref.current;
      }}
      onClick={(event) => {
        const shouldDismiss = pointerDownOnBackdropRef.current && event.target === ref.current;
        pointerDownOnBackdropRef.current = false;
        if (shouldDismiss) onDismiss?.();
      }}
    >
      <header className="dojo-modal-header">
        <div className="dojo-modal-header-main">
          <h2 id={titleId}>{title}</h2>
          {headerExtra}
        </div>
        {onDismiss && (
          <button type="button" className="dojo-icon-btn" aria-label="Close dialog" onClick={onDismiss}>
            <IconClose size={14} />
          </button>
        )}
      </header>
      <div id={bodyId} className={bodyClassName ? `dojo-modal-body ${bodyClassName}` : 'dojo-modal-body'}>{children}</div>
      {footer && <footer className="dojo-modal-footer">{footer}</footer>}
    </dialog>,
    document.body,
  );
});
