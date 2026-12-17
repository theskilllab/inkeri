// Reading a QR code with the camera of an iPhone or iPad.
//
// The plugin can show the camera over the whole app, but then with no way
// back. So it runs behind the page: the page turns transparent, and only a
// frame and a Cancel button stay on top.

import { create } from "./ui/dom";

/** The text of the scanned code, or `null` when called off. */
export async function scanCode(): Promise<string | null> {
  const camera = await import("@tauri-apps/plugin-barcode-scanner");
  let allowed = await camera.checkPermissions();
  if (allowed !== "granted") allowed = await camera.requestPermissions();
  if (allowed !== "granted") {
    throw new Error(
      "Inkeri may not use the camera. Allow it in the Settings app, or paste the code instead.",
    );
  }
  const view = create("div", "scan-view");
  const cancel = create("button", "primary", "Cancel");
  cancel.type = "button";
  view.append(
    create("p", "scan-say", "Point the camera at the code on your other device"),
    create("div", "scan-frame"),
    cancel,
  );
  let calledOff = false;
  cancel.addEventListener("click", () => {
    calledOff = true;
    void camera.cancel();
  });
  document.body.append(view);
  document.documentElement.dataset.scanning = "true";
  try {
    const found = await camera.scan({ windowed: true, formats: [camera.Format.QRCode] });
    return found.content;
  } catch (error) {
    if (calledOff) return null;
    throw error instanceof Error ? error : new Error(String(error));
  } finally {
    delete document.documentElement.dataset.scanning;
    view.remove();
  }
}
