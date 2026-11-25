import { describe, it, expect } from 'vitest';
import { schema } from '../src/index.js';

describe('Core Schema Compiler & Validator', () => {
  it('validates plain JSON schemas cleanly', () => {
    const jsonSchema = {
      type: 'object',
      required: ['id', 'tags'],
      additionalProperties: false,
      properties: {
        id: { type: 'integer', minimum: 1 },
        tags: { type: 'array', items: { type: 'string' }, minItems: 1 },
        mode: { type: 'string', enum: ['fast', 'safe'] },
      },
    };

    expect(schema.isPlainJsonSchema(jsonSchema)).toBe(true);
    expect(schema.validateSchema(jsonSchema, { id: 1, tags: ['a'], mode: 'fast' })).toEqual({
      id: 1,
      tags: ['a'],
      mode: 'fast',
    });

    expect(() => schema.validateSchema(jsonSchema, { id: 0, tags: [] })).toThrow();
    expect(() => schema.validateSchema(jsonSchema, { id: 1, tags: ['a'], extra: true })).toThrow();
  });

  it('converts Zod-like _def shapes to JSON Schema without external dependencies', () => {
    const fakeZod = {
      _def: {
        typeName: 'ZodObject',
        unknownKeys: 'strict',
        shape: () => ({
          email: { _def: { typeName: 'ZodString', checks: [{ kind: 'email' }], description: 'User email' } },
          count: { _def: { typeName: 'ZodDefault', defaultValue: () => 5, innerType: { _def: { typeName: 'ZodNumber', checks: [{ kind: 'int' }, { kind: 'min', value: 1 }] } } } },
        }),
      },
    };

    const compiled = schema.toJsonSchema(fakeZod);
    expect(compiled.type).toBe('object');
    expect(compiled.required).toEqual(['email']);
    expect(compiled.properties.email).toEqual({ type: 'string', format: 'email', description: 'User email' });
    expect(compiled.properties.count).toEqual({ type: 'integer', minimum: 1, default: 5 });
  });
});
