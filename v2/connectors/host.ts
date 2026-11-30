import type { Actor, InputField } from "../core";

export interface HostField {
  name: string;
  label: string;
  type: string;
  required: boolean;
  relation?: string;
  /** Scalar exposed by the adapter when its native type name differs. */
  valueType?: InputField["type"];
  unsetValue?: false;
}

export interface HostReader {
  describe(): Promise<HostField[]>;
  read(id: number): Promise<Record<string, unknown> | null>;
  /** Uses this authenticated principal on every call. Missing and inaccessible rows both return null. */
  readFor?(actor: Actor, id: number): Promise<Record<string, unknown> | null>;
  searchFor?(
    actor: Actor,
    query: { field: string; text: string; limit: number },
  ): Promise<Array<{ id: number; label: string }>>;
}
