// A small, strict JSON Schema subset validator for tool arguments.
//
// The model can only call the listed tools, and each call's arguments are validated
// against that tool's schema before anything runs. Only the keywords used by our tool
// schemas are supported: type, properties, required, additionalProperties, items, enum,
// minLength, maxLength, pattern, minimum, maximum, minItems, maxItems.

export type JsonSchema = {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean;
  items?: JsonSchema;
  enum?: unknown[];
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  description?: string;
  [key: string]: unknown;
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function typeMatches(type: string, value: unknown): boolean {
  switch (type) {
    case 'object':
      return isPlainObject(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      return true;
  }
}

function describeType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/** Validate a value against a schema. Returns a list of human-readable problems (empty = valid). */
export function validateJsonSchema(schema: JsonSchema, value: unknown, path = '$'): string[] {
  const errors: string[] = [];
  if (!isPlainObject(schema)) return errors;

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeMatches(t, value))) {
      errors.push(`${path}: expected ${types.join(' or ')}, got ${describeType(value)}`);
      return errors;
    }
  }

  if (schema.enum !== undefined && !schema.enum.some((allowed) => allowed === value)) {
    errors.push(`${path}: must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}`);
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${path}: must be at least ${schema.minLength} character(s)`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(`${path}: must be at most ${schema.maxLength} character(s)`);
    }
    if (schema.pattern !== undefined) {
      let re: RegExp | null = null;
      try {
        re = new RegExp(schema.pattern);
      } catch {
        errors.push(`${path}: schema has an invalid pattern`);
      }
      if (re && !re.test(value)) errors.push(`${path}: does not match the required format`);
    }
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: must be >= ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path}: must be <= ${schema.maximum}`);
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${path}: must contain at least ${schema.minItems} item(s)`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      errors.push(`${path}: must contain at most ${schema.maxItems} item(s)`);
    }
    if (schema.items !== undefined) {
      value.forEach((item, i) => {
        errors.push(...validateJsonSchema(schema.items as JsonSchema, item, `${path}[${i}]`));
      });
    }
  }

  if (isPlainObject(value)) {
    const props = schema.properties ?? {};
    for (const key of schema.required ?? []) {
      if (!(key in value) || value[key] === undefined) errors.push(`${path}.${key}: is required`);
    }
    for (const [key, propValue] of Object.entries(value)) {
      if (propValue === undefined) continue;
      const propSchema = props[key];
      if (propSchema !== undefined) {
        errors.push(...validateJsonSchema(propSchema, propValue, `${path}.${key}`));
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${key}: is not an allowed argument`);
      }
    }
  }

  return errors;
}

export type ParsedArguments = { ok: true; args: Record<string, unknown> } | { ok: false; errors: string[] };

/** Validate raw tool arguments (must be a plain object) against a tool schema. */
export function validateToolArguments(schema: JsonSchema, raw: unknown): ParsedArguments {
  if (!isPlainObject(raw)) return { ok: false, errors: ['$: arguments must be a JSON object'] };
  const errors = validateJsonSchema(schema, raw, '$');
  return errors.length === 0 ? { ok: true, args: raw } : { ok: false, errors };
}
