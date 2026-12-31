// src/app/use-form.ts -- a form an outside system asks for (src/app/form-fields.ts), as it is being filled in.

import { useCallback, useState } from "react";

import type { FormField } from "@/api/answers.ts";
import { contentOf, startValues, type FormValues } from "@/app/form-fields.ts";

interface Form {
  values: FormValues;
  setValues(values: FormValues): void;
  /** The sentence that says what is missing; there once it was read with something missing. */
  missing: string | null;
  /** What is sent for it, or null while something is missing. */
  read(): Record<string, unknown> | null;
}

export function useForm(fields: readonly FormField[]): Form {
  const [values, setValues] = useState(() => startValues(fields));
  const [missing, setMissing] = useState<string | null>(null);
  const read = useCallback(() => {
    const { content, error } = contentOf(fields, values);
    setMissing(error ?? null);
    return content ?? null;
  }, [fields, values]);
  return { values, setValues, missing, read };
}
