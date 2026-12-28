/** Whether a dialog, popover or menu is open and should get the keys first. */
export const layerOpen = () =>
  document.querySelector('dialog[open], [role="dialog"]:not(dialog), [role="alertdialog"]:not(dialog), [role="listbox"]') != null;
