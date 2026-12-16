// A small form in a dialog. The webview on a Mac or iPad has no
// `window.prompt`, so anything the app asks for is asked here.

import { create } from "./dom";

export interface PromptField {
  name: string;
  label: string;
  value?: string;
  placeholder?: string;
  /** Offered below the field, narrowed while typing. */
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
      input.defaultValue = field.value ?? "";
      input.placeholder = field.placeholder ?? "";
      input.autocomplete = "off";
      label.append(input);
      form.append(label);
      if (field.suggestions?.length) form.append(choices(input, field.suggestions));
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

/** Buttons that fill in `input`. Not a `<datalist>`: in WebKit, its list
 * swallows the Enter that should send the form. */
function choices(input: HTMLInputElement, values: string[]): HTMLElement {
  const row = create("div", "prompt-choices");
  const show = () => {
    const typed = input.value.trim().toLowerCase();
    // What the field was opened with is no search.
    const wanted = input.value === input.defaultValue ? "" : typed;
    const shown = values.filter(
      (value) => value.toLowerCase().includes(wanted) && value.toLowerCase() !== typed,
    );
    row.replaceChildren(
      ...shown.slice(0, 8).map((value) => {
        const button = create("button", "prompt-choice", value);
        button.type = "button";
        button.addEventListener("click", () => {
          input.value = value;
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.focus();
        });
        return button;
      }),
    );
    row.hidden = shown.length === 0;
  };
  input.addEventListener("input", show);
  show();
  return row;
}
