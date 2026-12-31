// src/app/form-fields-view.tsx -- the fields of a form an outside system asks for (src/app/form-fields.ts): connecting an
// account, and what an agent's tool asks.

import type { ReactNode } from "react";

import type { FormField } from "@/api/answers.ts";
import { Input, Label } from "@clankerlabs/common/ui";
import { CONNECTORS } from "@/copy/index.ts";
import { toggled, type FormValue, type FormValues } from "@/app/form-fields.ts";

/** A box to tick. The words are part of what a finger hits: the box alone is too small. */
export function CheckRow({
  label,
  on,
  onFlip,
  testID,
  disabled = false,
}: {
  label: ReactNode;
  on: boolean;
  onFlip: (on: boolean) => void;
  testID: string;
  disabled?: boolean;
}) {
  return (
    <Label className="flex min-h-11 items-center gap-3">
      <input
        type="checkbox"
        className="size-5 shrink-0 accent-primary"
        checked={on}
        disabled={disabled}
        onChange={(e) => onFlip(e.target.checked)}
        data-testid={testID}
      />
      <span className="min-w-0 break-words">{label}</span>
    </Label>
  );
}

/** One of a few, in the browser's own list. Its id is its test id too. */
export function Select({
  id,
  value,
  onChange,
  disabled = false,
  children,
}: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <select
      id={id}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      className="h-11 w-full rounded-(--radius-control) border border-input bg-background px-3 text-base sm:text-sm"
      data-testid={id}
    >
      {children}
    </select>
  );
}

function Field({
  field,
  value,
  onChange,
}: {
  field: FormField;
  value: FormValue;
  onChange: (v: FormValue) => void;
}) {
  const id = `form-${field.name}`;
  const text = typeof value === "string" ? value : "";
  const name = (
    <>
      {field.label}
      {field.required ? <span className="text-destructive"> *</span> : null}
    </>
  );
  const hint = field.hint ? (
    <span className="text-xs text-subtle-foreground">{field.hint}</span>
  ) : null;
  if (field.kind === "yesno")
    return (
      <div className="flex flex-col">
        <CheckRow
          testID={id}
          label={name}
          on={value === true}
          onFlip={onChange}
        />
        {hint}
      </div>
    );
  if (field.kind === "choices") {
    const on = Array.isArray(value) ? value : [];
    return (
      <fieldset className="flex flex-col">
        <legend className="text-sm font-medium">{name}</legend>
        {hint}
        {(field.options ?? []).map((o, i) => (
          <CheckRow
            key={i}
            testID={`${id}-${i}`}
            label={o.label}
            on={on.includes(String(i))}
            onFlip={(yes) => onChange(toggled(on, String(i), yes))}
          />
        ))}
      </fieldset>
    );
  }
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{name}</Label>
      {hint}
      {field.kind === "choice" ? (
        <Select id={id} value={text} onChange={onChange}>
          <option value="">{CONNECTORS.choose}</option>
          {(field.options ?? []).map((o, i) => (
            <option key={i} value={i}>
              {o.label}
            </option>
          ))}
        </Select>
      ) : (
        <Input
          id={id}
          type={field.kind === "secret" ? "password" : "text"}
          inputMode={
            field.kind === "number"
              ? "decimal"
              : field.kind === "integer"
                ? "numeric"
                : undefined
          }
          // A key of a service is not this app's password: no manager offers one, or offers to keep it.
          autoComplete={field.kind === "secret" ? "new-password" : "off"}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          value={text}
          onChange={(e) => onChange(e.target.value)}
          data-testid={id}
        />
      )}
    </div>
  );
}

export function FormFields({
  fields,
  values,
  onChange,
}: {
  fields: readonly FormField[];
  values: FormValues;
  onChange: (values: FormValues) => void;
}) {
  return fields.map((f) => (
    <Field
      key={f.name}
      field={f}
      value={values[f.name] ?? ""}
      onChange={(v) => onChange({ ...values, [f.name]: v })}
    />
  ));
}
