/**
 * Strict Structured Outputs schemas. Strict mode requires every property to be
 * listed in `required` and `additionalProperties: false`; optional values are
 * expressed as nullable.
 */
export type JsonSchemaSpec = { name: string; schema: Record<string, unknown> };

const str = { type: 'string' };
const nullableStr = { type: ['string', 'null'] };
const nullableNum = { type: ['number', 'null'] };

function obj(properties: Record<string, unknown>) {
  return {
    type: 'object',
    properties,
    required: Object.keys(properties),
    additionalProperties: false
  };
}
const arr = (items: unknown) => ({ type: 'array', items });

export const MENU_SCHEMA: JsonSchemaSpec = {
  name: 'menu_extraction',
  schema: obj({
    meals: arr(
      obj({
        name: str,
        category: nullableStr,
        description: nullableStr,
        price: { anyOf: [{ type: 'number' }, { type: 'string' }, { type: 'null' }] },
        price_tiers: arr(obj({ label: nullableStr, price: { type: 'number' } })),
        protein: nullableStr,
        style: nullableStr,
        tags: arr(str),
        ingredients: arr(str),
        contains_shellfish: { type: 'boolean' },
        source_pages: arr({ type: 'integer' })
      })
    )
  })
};

export const WINE_SCHEMA: JsonSchemaSpec = {
  name: 'wine_list_extraction',
  schema: obj({
    wines: arr(
      obj({
        page: { type: ['integer', 'null'] },
        section: nullableStr,
        category: nullableStr,
        bin: nullableStr,
        wine: str,
        vintage: nullableStr,
        prices: obj({
          glass: nullableNum,
          carafe: nullableNum,
          half_bottle: nullableNum,
          bottle: nullableNum
        }),
        other_prices: arr(obj({ label: str, price: { type: 'number' } }))
      })
    )
  })
};
