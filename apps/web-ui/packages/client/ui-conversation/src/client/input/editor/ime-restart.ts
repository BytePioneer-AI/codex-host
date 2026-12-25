// WebView2 can restart an empty draft's composition, then replace only the
// suffix of its own preedit. Only remove a prefix proven to belong to that preedit.
export function registerCompositionRestart(root: HTMLElement): () => void {
  let composing = false;
  let preedit = "";
  let stranded = "";

  const start = () => {
    preedit = "";
    stranded = "";
    if (composing && root.textContent === "") {
      root.addEventListener("beforeinput", track);
    }
    composing = true;
  };
  const track = (event: InputEvent) => {
    if (event.inputType !== "insertCompositionText") return;
    const range = event.getTargetRanges()[0];
    if (
      preedit &&
      range &&
      range.startContainer === root.firstChild?.firstChild &&
      range.startContainer === range.endContainer &&
      range.startOffset === 1 &&
      range.endOffset === preedit.length &&
      range.startContainer.textContent === preedit
    ) {
      stranded = preedit.charAt(0);
      root.addEventListener("input", correct, { capture: true, once: true });
    }
    preedit = event.data ?? "";
  };
  const reset = () => {
    root.removeEventListener("input", correct, true);
    composing = false;
    root.removeEventListener("beforeinput", track);
    preedit = "";
    stranded = "";
  };
  const correct = () => {
    const text = root.firstChild?.firstChild;
    if (stranded && text instanceof Text && text.data === stranded + preedit) {
      text.deleteData(0, 1);
    }
  };
  root.addEventListener("compositionstart", start);
  root.addEventListener("compositionend", reset);
  root.addEventListener("blur", reset);
  return () => {
    reset();
    root.removeEventListener("compositionstart", start);
    root.removeEventListener("compositionend", reset);
    root.removeEventListener("blur", reset);
  };
}
