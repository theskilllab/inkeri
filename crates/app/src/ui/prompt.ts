// A small form in a dialog. The webview on a Mac or iPad has no
// `window.prompt`, so anything the app asks for is asked here.

import { create } from "./dom";

export interface PromptField {
  name: string;
  label: string;
  value?: string;
  placeholder?: string;
  /** Offered while typing. */
  suggestions?: string[];
  /** The form can be sent with this left empty. */
  optional?: boolean;
}

/** Resolves to the typed values, or `null` when the dialog was closed. */
export function promptDialog(
  title: string,
  fields: PromptField[],
  confirmLabel: string,
): Promise<Record<string, string> | null> {
  const previousFocus = document.activeElement as HTMLElement | null;
  return new Promise((resolve) => {
    const dialog = create("dialog", "prompt-dialog");
    const form = create("form", "prompt-form");
    form.noValidate = true;
    const heading = create("h2", "dialog-title", title);
    heading.id = "prompt-title";
    dialog.setAttribute("aria-labelledby", heading.id);
    form.append(heading);

    const inputs = fields.map((field) => {
      const label = create("label", "prompt-field");
      label.append(create("span", "", field.label));
      const input = create("input");
      input.type = "text";
      input.name = field.name;
      input.value = field.value ?? "";
      input.placeholder = field.placeholder ?? "";
      input.autocomplete = "off";
      if (field.suggestions?.length) {
        const list = create("datalist");
        list.id = `prompt-${field.name}`;
        for (const value of field.suggestions) list.append(new Option(value, value));
        input.setAttribute("list", list.id);
        label.append(list);
      }
      label.append(input);
      form.append(label);
      return input;
    });

    const actions = create("div", "dialog-actions");
    const cancel = create("button", "ghost", "Cancel");
    cancel.type = "button";
    const confirm = create("button", "primary", confirmLabel);
    confirm.type = "submit";
    actions.append(cancel, confirm);
    form.append(actions);
    dialog.append(form);

    let result: Record<string, string> | null = null;
    const ready = () =>
      fields.every((field, index) => field.optional || inputs[index].value.trim() !== "");
    const update = () => {
      confirm.disabled = !ready();
    };
    form.addEventListener("input", update);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!ready()) return;
      result = Object.fromEntries(
        fields.map((field, index) => [field.name, inputs[index].value.trim()]),
      );
      dialog.close();
    });
    cancel.addEventListener("click", () => dialog.close());
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) dialog.close();
    });
    // The app's own Escape handling must not also close what is behind.
    dialog.addEventListener("keydown", (event) => event.stopPropagation());
    dialog.addEventListener("close", () => {
      dialog.remove();
      if (previousFocus?.isConnected) previousFocus.focus();
      resolve(result);
    });

    document.body.append(dialog);
    update();
    dialog.showModal();
    inputs[0]?.focus();
    inputs[0]?.select();
  });
}
