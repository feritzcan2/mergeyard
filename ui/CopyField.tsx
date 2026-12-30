import { useRef, useState } from "react";
import "./copy-field.css";

/** A text that a person needs somewhere else, for example in a terminal or in
 *  another browser. */
export function CopyField({
  id,
  label,
  value,
  action = "Copy",
}: {
  /** For the label. */
  id?: string;
  /** Without a visible one. */
  label?: string;
  value: string;
  action?: string;
}) {
  const field = useRef<HTMLInputElement>(null);
  // Another text is not copied yet.
  const [copied, setCopied] = useState<string>();
  const [failed, setFailed] = useState(false);
  async function copy() {
    let done = true;
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      // Browsers have no clipboard for a page without HTTPS.
      field.current?.select();
      done = document.execCommand("copy");
    }
    setCopied(done ? value : undefined);
    setFailed(!done);
  }
  return (
    <>
      <div className="copyField">
        <input
          id={id}
          aria-label={label}
          ref={field}
          readOnly
          value={value}
          onFocus={(e) => e.target.select()}
        />
        <button type="button" onClick={() => void copy()}>
          {copied === value ? "Copied" : action}
        </button>
      </div>
      {failed && <p role="alert">Select the text and copy it.</p>}
    </>
  );
}
