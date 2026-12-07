import { cloneElement, isValidElement, useId, type ReactElement, type ReactNode } from "react";
import { Icon } from "./Icon";

/**
 * Label, hint and error wired to the control with ids, so screen readers announce all three.
 * The child is a single input, select or textarea; Field adds id, aria-describedby and aria-invalid.
 * A `prefix` (such as "$") is drawn inside the input's frame, so the child itself stays the labelled control.
 */
export function Field({
  label,
  hint,
  error,
  optional,
  prefix,
  children,
  id: givenId,
}: {
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  optional?: boolean;
  prefix?: ReactNode;
  children: ReactElement<Record<string, unknown>>;
  id?: string;
}) {
  const auto = useId();
  const id = givenId ?? `f${auto}`;
  const hintId = hint ? `${id}-hint` : undefined;
  const errId = error ? `${id}-err` : undefined;
  const describedBy = [hintId, errId].filter(Boolean).join(" ") || undefined;
  const control = isValidElement(children)
    ? cloneElement(children, { id, "aria-describedby": describedBy, "aria-invalid": error ? true : undefined })
    : children;
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>
        {label}
        {optional ? <span className="optional"> (optional)</span> : null}
      </label>
      {hint ? (
        <div className="field-hint" id={hintId}>
          {hint}
        </div>
      ) : null}
      {prefix ? (
        <span className="input-affix">
          <span className="affix" aria-hidden="true">
            {prefix}
          </span>
          {control}
        </span>
      ) : (
        control
      )}
      {error ? <FieldError id={errId}>{error}</FieldError> : null}
    </div>
  );
}

export function FieldError({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <div className="field-error" id={id} role="alert">
      <Icon name="alertCircle" size={15} />
      <span>{children}</span>
    </div>
  );
}
