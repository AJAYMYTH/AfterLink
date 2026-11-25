const { ValidationError } = require('./errors');

function isZodSchema(schema) {
  return Boolean(
    schema &&
    typeof schema === 'object' &&
    (typeof schema.safeParse === 'function' || typeof schema.parse === 'function' || schema._def || schema._zod)
  );
}

function isPlainJsonSchema(schema) {
  return Boolean(
    schema &&
    typeof schema === 'object' &&
    !isZodSchema(schema) &&
    (schema.type || schema.properties || schema.anyOf || schema.oneOf || schema.$schema)
  );
}

function convertZodV3(def) {
  if (!def || !def.typeName) {
    return { type: 'object', additionalProperties: true };
  }

  const desc = def.description;
  const applyMeta = (obj) => (desc ? { ...obj, description: desc } : obj);

  switch (def.typeName) {
    case 'ZodString': {
      const schema = { type: 'string' };
      for (const check of def.checks || []) {
        if (check.kind === 'min') schema.minLength = check.value;
        if (check.kind === 'max') schema.maxLength = check.value;
        if (check.kind === 'email') schema.format = 'email';
        if (check.kind === 'url') schema.format = 'uri';
        if (check.kind === 'uuid') schema.format = 'uuid';
        if (check.kind === 'regex' && check.regex) schema.pattern = check.regex.source;
      }
      return applyMeta(schema);
    }
    case 'ZodNumber':
    case 'ZodBigInt': {
      const schema = { type: 'number' };
      for (const check of def.checks || []) {
        if (check.kind === 'int') schema.type = 'integer';
        if (check.kind === 'min') {
          if (check.inclusive === false) schema.exclusiveMinimum = check.value;
          else schema.minimum = check.value;
        }
        if (check.kind === 'max') {
          if (check.inclusive === false) schema.exclusiveMaximum = check.value;
          else schema.maximum = check.value;
        }
      }
      return applyMeta(schema);
    }
    case 'ZodBoolean':
      return applyMeta({ type: 'boolean' });
    case 'ZodNull':
      return applyMeta({ type: 'null' });
    case 'ZodLiteral':
      return applyMeta({ const: def.value });
    case 'ZodEnum':
      return applyMeta({ type: 'string', enum: [...(def.values || [])] });
    case 'ZodNativeEnum':
      return applyMeta({ enum: Object.values(def.values || {}) });
    case 'ZodArray': {
      const schema = {
        type: 'array',
        items: def.type ? toJsonSchema(def.type) : {},
      };
      if (def.minLength) schema.minItems = def.minLength.value;
      if (def.maxLength) schema.maxItems = def.maxLength.value;
      return applyMeta(schema);
    }
    case 'ZodObject': {
      const shape = typeof def.shape === 'function' ? def.shape() : (def.shape || {});
      const properties = {};
      const required = [];
      for (const [key, fieldSchema] of Object.entries(shape)) {
        const { schema: jsonField, isOptional } = unwrapOptional(fieldSchema);
        properties[key] = jsonField;
        if (!isOptional) {
          required.push(key);
        }
      }
      const out = {
        type: 'object',
        properties,
        additionalProperties: def.unknownKeys === 'passthrough',
      };
      if (required.length > 0) {
        out.required = required;
      }
      return applyMeta(out);
    }
    case 'ZodRecord':
      return applyMeta({
        type: 'object',
        additionalProperties: def.valueType ? toJsonSchema(def.valueType) : true,
      });
    case 'ZodUnion':
    case 'ZodDiscriminatedUnion':
      return applyMeta({
        anyOf: (def.options || []).map((opt) => toJsonSchema(opt)),
      });
    case 'ZodTuple':
      return applyMeta({
        type: 'array',
        prefixItems: (def.items || []).map((item) => toJsonSchema(item)),
      });
    case 'ZodOptional':
      return applyMeta(toJsonSchema(def.innerType));
    case 'ZodDefault': {
      const inner = toJsonSchema(def.innerType);
      let defaultValue;
      try {
        defaultValue = typeof def.defaultValue === 'function' ? def.defaultValue() : def.defaultValue;
      } catch {
        defaultValue = undefined;
      }
      return applyMeta(defaultValue !== undefined ? { ...inner, default: defaultValue } : inner);
    }
    case 'ZodNullable': {
      const inner = toJsonSchema(def.innerType);
      return applyMeta({ anyOf: [inner, { type: 'null' }] });
    }
    case 'ZodEffects':
      return applyMeta(toJsonSchema(def.schema));
    case 'ZodAny':
    case 'ZodUnknown':
    default:
      return applyMeta({});
  }
}

function unwrapOptional(zodSchema) {
  if (!zodSchema || !zodSchema._def) {
    return { schema: toJsonSchema(zodSchema), isOptional: false };
  }
  const typeName = zodSchema._def.typeName;
  if (typeName === 'ZodOptional' || typeName === 'ZodDefault') {
    const inner = unwrapOptional(zodSchema._def.innerType);
    const json = toJsonSchema(zodSchema);
    return { schema: json, isOptional: true, inner };
  }
  return { schema: toJsonSchema(zodSchema), isOptional: false };
}

function toJsonSchema(schema) {
  if (!schema) {
    return { type: 'object', properties: {} };
  }
  if (isPlainJsonSchema(schema)) {
    return schema;
  }
  if (schema._def && schema._def.typeName) {
    return convertZodV3(schema._def);
  }
  if (typeof schema.toJSONSchema === 'function') {
    return schema.toJSONSchema();
  }
  return { type: 'object', additionalProperties: true };
}

function validateJsonSchemaValue(schema, value, path = '', issues = []) {
  if (!schema || typeof schema !== 'object') return issues;

  if (schema.const !== undefined && value !== schema.const) {
    issues.push({ path: path || '(root)', message: `Expected constant ${JSON.stringify(schema.const)}` });
    return issues;
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    issues.push({ path: path || '(root)', message: `Expected one of: ${schema.enum.join(', ')}` });
    return issues;
  }

  if (Array.isArray(schema.anyOf)) {
    const anyPassed = schema.anyOf.some((sub) => validateJsonSchemaValue(sub, value, path, []).length === 0);
    if (!anyPassed) {
      issues.push({ path: path || '(root)', message: 'Value does not match any allowed schema variant' });
    }
    return issues;
  }

  if (schema.type) {
    const type = schema.type;
    if (type === 'object') {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        issues.push({ path: path || '(root)', message: 'Expected object' });
        return issues;
      }
      if (Array.isArray(schema.required)) {
        for (const reqKey of schema.required) {
          if (value[reqKey] === undefined) {
            issues.push({ path: path ? `${path}.${reqKey}` : reqKey, message: 'Required field is missing' });
          }
        }
      }
      if (schema.properties) {
        for (const [propKey, propSchema] of Object.entries(schema.properties)) {
          if (value[propKey] !== undefined) {
            const subPath = path ? `${path}.${propKey}` : propKey;
            validateJsonSchemaValue(propSchema, value[propKey], subPath, issues);
          }
        }
      }
      if (schema.additionalProperties === false && schema.properties) {
        for (const key of Object.keys(value)) {
          if (!(key in schema.properties)) {
            issues.push({ path: path ? `${path}.${key}` : key, message: `Unknown property '${key}'` });
          }
        }
      }
    } else if (type === 'array') {
      if (!Array.isArray(value)) {
        issues.push({ path: path || '(root)', message: 'Expected array' });
        return issues;
      }
      if (schema.minItems !== undefined && value.length < schema.minItems) {
        issues.push({ path: path || '(root)', message: `Expected at least ${schema.minItems} items` });
      }
      if (schema.maxItems !== undefined && value.length > schema.maxItems) {
        issues.push({ path: path || '(root)', message: `Expected at most ${schema.maxItems} items` });
      }
      if (schema.items) {
        value.forEach((item, idx) => {
          validateJsonSchemaValue(schema.items, item, `${path || 'items'}[${idx}]`, issues);
        });
      }
    } else if (type === 'string') {
      if (typeof value !== 'string') {
        issues.push({ path: path || '(root)', message: 'Expected string' });
      } else {
        if (schema.minLength !== undefined && value.length < schema.minLength) {
          issues.push({ path: path || '(root)', message: `String length must be >= ${schema.minLength}` });
        }
        if (schema.maxLength !== undefined && value.length > schema.maxLength) {
          issues.push({ path: path || '(root)', message: `String length must be <= ${schema.maxLength}` });
        }
        if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
          issues.push({ path: path || '(root)', message: `String does not match pattern ${schema.pattern}` });
        }
      }
    } else if (type === 'number' || type === 'integer') {
      if (typeof value !== 'number' || Number.isNaN(value)) {
        issues.push({ path: path || '(root)', message: `Expected ${type}` });
      } else {
        if (type === 'integer' && !Number.isInteger(value)) {
          issues.push({ path: path || '(root)', message: 'Expected integer' });
        }
        if (schema.minimum !== undefined && value < schema.minimum) {
          issues.push({ path: path || '(root)', message: `Must be >= ${schema.minimum}` });
        }
        if (schema.maximum !== undefined && value > schema.maximum) {
          issues.push({ path: path || '(root)', message: `Must be <= ${schema.maximum}` });
        }
      }
    } else if (type === 'boolean') {
      if (typeof value !== 'boolean') {
        issues.push({ path: path || '(root)', message: 'Expected boolean' });
      }
    } else if (type === 'null') {
      if (value !== null) {
        issues.push({ path: path || '(root)', message: 'Expected null' });
      }
    }
  }

  return issues;
}

function validateSchema(schema, value, requestId) {
  if (!schema) return value;

  if (typeof schema === 'function') {
    return schema(value);
  }

  if (typeof schema.safeParse === 'function') {
    const result = schema.safeParse(value);
    if (!result.success) {
      throw ValidationError.fromZodError(result.error, { requestId });
    }
    return result.data;
  }

  if (typeof schema.parse === 'function') {
    try {
      return schema.parse(value);
    } catch (err) {
      if (err && Array.isArray(err.issues)) {
        throw ValidationError.fromZodError(err, { requestId });
      }
      throw new ValidationError(err.message || 'Validation failed', { requestId });
    }
  }

  if (isPlainJsonSchema(schema)) {
    const issues = validateJsonSchemaValue(schema, value);
    if (issues.length > 0) {
      throw new ValidationError(
        issues.map((i) => `${i.path}: ${i.message}`).join('; '),
        { requestId, details: { fields: issues } }
      );
    }
    return value;
  }

  return value;
}

module.exports = {
  isZodSchema,
  isPlainJsonSchema,
  toJsonSchema,
  validateSchema,
  validateJsonSchemaValue,
};
