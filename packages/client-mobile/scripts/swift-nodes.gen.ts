/**
 * Writes `NativeViewNodes.swift`, the Swift `Decodable` types of the iOS
 * Native view tree, by walking the Effect Schema AST of
 * `@laika/client/view/chat.ios-nodes.schema` (see that file for the mapping
 * and the `swift` / `swiftEnum` / `swiftCase` annotations).
 *
 * Every field decodes into a local, in schema order, so a fallback
 * expression may name the fields before it (`displayText` falls back to
 * `content`). Anything the mapping does not cover throws, rather than
 * writing Swift that decodes something else.
 */
import { SchemaAST, type Schema } from 'effect';
import type {
  SwiftEnumAnnotation,
  SwiftFieldAnnotation,
} from '@laika/client/view/chat.ios-nodes.schema';

const IND = '    ';
const ONE_LINE_MAX = 100;

/** Swift keywords a field or case name would have to escape. */
const SWIFT_KEYWORDS = new Set(
  (
    'associatedtype class deinit enum extension fileprivate func import init inout internal let ' +
    'open operator private precedencegroup protocol public rethrows static struct subscript ' +
    'typealias var break case catch continue default defer do else fallthrough for guard if in ' +
    'repeat return throw switch where while Any as await false is nil self Self super throws true try'
  ).split(' '),
);

/** Locals the generated `init(from:)` declares itself. */
const RESERVED_LOCALS = new Set(['c', 'tag', 'decoder']);

const fail = (message: string): never => {
  throw new Error(`swift-nodes.gen: ${message}`);
};

const ident = (name: string): string =>
  SWIFT_KEYWORDS.has(name) ? `\`${name}\`` : name;

const annotationsOf = (ast: SchemaAST.AST): Schema.Annotations.Annotations =>
  SchemaAST.resolve(ast) ?? {};

const identifierOf = (ast: SchemaAST.AST): string | undefined => {
  const id = annotationsOf(ast)['identifier'];
  return typeof id === 'string' ? id : undefined;
};

const descriptionOf = (ast: SchemaAST.AST): string | undefined => {
  const d = annotationsOf(ast)['description'];
  return typeof d === 'string' ? d : undefined;
};

const isInt = (ast: SchemaAST.AST): boolean =>
  (ast.checks ?? []).some(
    (check) =>
      check._tag === 'Filter' &&
      (check.annotations as { representation?: { id?: string } } | undefined)
        ?.representation?.id === 'effect/schema/isInt',
  );

const deref = (ast: SchemaAST.AST): SchemaAST.AST =>
  ast._tag === 'Suspend' ? deref(ast.thunk()) : ast;

const isStringLiteral = (ast: SchemaAST.AST): boolean =>
  ast._tag === 'Literal' && typeof ast.literal === 'string';

/** The named types fields refer to, to check each one is generated. */
type Refs = Set<string>;

/** The Swift type of a (non-nullable) schema. */
const swiftType = (ast: SchemaAST.AST, where: string, refs: Refs): string => {
  const target = deref(ast);
  const named = identifierOf(target);
  if (named && (target._tag === 'Objects' || target._tag === 'Union')) {
    refs.add(named);
    return named;
  }
  switch (target._tag) {
    case 'String':
      return 'String';
    case 'Boolean':
      return 'Bool';
    case 'Number':
      return isInt(target) ? 'Int' : 'Double';
    case 'Literal':
      if (isStringLiteral(target)) return 'String';
      return fail(`${where}: only string literals map to Swift`);
    case 'Union':
      if (target.types.every(isStringLiteral)) return 'String';
      return fail(`${where}: an unnamed union must be string literals`);
    case 'Arrays':
      if (target.elements.length === 0 && target.rest.length === 1) {
        return `[${swiftType(target.rest[0]!, where, refs)}]`;
      }
      return fail(`${where}: only plain arrays map to Swift`);
    default:
      return fail(`${where}: no Swift type for a ${target._tag} schema`);
  }
};

interface SwiftField {
  readonly name: string;
  /** The Swift type without the `?`. */
  readonly type: string;
  readonly nullable: boolean;
  readonly decode: SwiftFieldAnnotation;
  readonly description: string | undefined;
}

const fieldOf = (
  ps: SchemaAST.PropertySignature,
  owner: string,
  refs: Refs,
): SwiftField => {
  const name = String(ps.name);
  const where = `${owner}.${name}`;
  if (typeof ps.name !== 'string') fail(`${where}: keys must be strings`);
  if (ps.type.context?.isOptional) {
    fail(`${where}: optional keys are not mapped; use Schema.NullOr`);
  }
  if (RESERVED_LOCALS.has(name)) {
    fail(`${where}: "${name}" clashes with a local of init(from:)`);
  }
  const ast = ps.type;
  const swift = annotationsOf(ast)['swift'] as SwiftFieldAnnotation | undefined;
  const decode = swift ?? {};
  let nullable = false;
  let inner: SchemaAST.AST = ast;
  if (ast._tag === 'Union' && !identifierOf(ast)) {
    const nonNull = ast.types.filter((t) => t._tag !== 'Null');
    if (nonNull.length !== ast.types.length) {
      nullable = true;
      if (nonNull.length !== 1) {
        fail(`${where}: NullOr of a union is not mapped`);
      }
      inner = nonNull[0]!;
    }
  }
  if (nullable && decode.fallback !== undefined) {
    fail(`${where}: a nullable field can't have a fallback`);
  }
  if (!nullable && decode.lenient && decode.fallback === undefined) {
    fail(`${where}: a lenient non-null field needs a fallback`);
  }
  return {
    name,
    type: swiftType(inner, where, refs),
    nullable,
    decode,
    description: descriptionOf(ast),
  };
};

const declaredType = (f: SwiftField): string =>
  f.nullable ? `${f.type}?` : f.type;

const decodeExpr = (f: SwiftField): string => {
  const args = `${f.type}.self, forKey: .${f.name}`;
  if (f.nullable) {
    return f.decode.lenient
      ? `try? c.decodeIfPresent(${args})`
      : `try c.decodeIfPresent(${args})`;
  }
  if (f.decode.fallback === undefined) return `try c.decode(${args})`;
  return f.decode.lenient
    ? `(try? c.decode(${args})) ?? ${f.decode.fallback}`
    : `(try c.decodeIfPresent(${args})) ?? ${f.decode.fallback}`;
};

const docLines = (
  indent: string,
  text: string | undefined,
): ReadonlyArray<string> =>
  text === undefined
    ? []
    : text.split('\n').map((line) => `${indent}/// ${line}`.trimEnd());

/** `private enum CodingKeys`, wrapped like hand-written Swift. */
const codingKeys = (names: ReadonlyArray<string>): ReadonlyArray<string> => {
  const lines: string[] = [];
  let current = '';
  for (const name of names.map(ident)) {
    const next = current === '' ? name : `${current}, ${name}`;
    if (`${IND}${IND}case ${next}`.length > ONE_LINE_MAX && current !== '') {
      lines.push(`${IND}${IND}case ${current}`);
      current = name;
    } else {
      current = next;
    }
  }
  if (current !== '') lines.push(`${IND}${IND}case ${current}`);
  return [
    `${IND}private enum CodingKeys: String, CodingKey {`,
    ...lines,
    `${IND}}`,
  ];
};

/** `name(a, b)` on one line when it fits, else one argument per line. */
const call = (
  indent: string,
  head: string,
  args: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const oneLine = `${indent}${head}(${args.join(', ')})`;
  if (oneLine.length <= ONE_LINE_MAX) return [oneLine];
  return [
    `${indent}${head}(`,
    ...args.map(
      (a, i) => `${indent}${IND}${a}${i < args.length - 1 ? ',' : ''}`,
    ),
    `${indent})`,
  ];
};

const generateStruct = (
  name: string,
  ast: SchemaAST.Objects,
  refs: Refs,
): ReadonlyArray<string> => {
  const fields = ast.propertySignatures.map((ps) => fieldOf(ps, name, refs));
  const lines = [
    ...docLines('', descriptionOf(ast)),
    `public struct ${name}: Decodable, Equatable {`,
  ];
  for (const f of fields) {
    lines.push(
      ...docLines(IND, f.description),
      `${IND}public let ${ident(f.name)}: ${declaredType(f)}`,
    );
  }
  // Synthesized `Decodable` is exactly the default mapping (required, and
  // `decodeIfPresent` for optionals); anything relaxed needs its own init.
  const custom = fields.some(
    (f) => f.decode.fallback !== undefined || f.decode.lenient,
  );
  if (custom) {
    lines.push(
      '',
      ...codingKeys(fields.map((f) => f.name)),
      '',
      `${IND}public init(from decoder: Decoder) throws {`,
      `${IND}${IND}let c = try decoder.container(keyedBy: CodingKeys.self)`,
      ...fields.map(
        (f) => `${IND}${IND}let ${ident(f.name)} = ${decodeExpr(f)}`,
      ),
      ...fields.map((f) => `${IND}${IND}self.${f.name} = ${ident(f.name)}`),
      `${IND}}`,
    );
  }
  lines.push('}');
  return lines;
};

interface SwiftCase {
  readonly tag: string;
  readonly caseName: string;
  readonly fields: ReadonlyArray<SwiftField>;
  readonly description: string | undefined;
}

/** The literal key every variant of a tagged union has (`_tag`, `type`). */
const discriminatorOf = (
  name: string,
  variants: ReadonlyArray<SchemaAST.Objects>,
): string => {
  const literalKeys = (v: SchemaAST.Objects) =>
    v.propertySignatures
      .filter((ps) => isStringLiteral(ps.type))
      .map((ps) => String(ps.name));
  const shared = literalKeys(variants[0]!).filter((key) =>
    variants.every((v) => literalKeys(v).includes(key)),
  );
  if (shared.length !== 1) {
    fail(`${name}: expected one literal tag key, found [${shared.join(', ')}]`);
  }
  return shared[0]!;
};

const generateEnum = (
  name: string,
  ast: SchemaAST.Union,
  refs: Refs,
): ReadonlyArray<string> => {
  const variants = ast.types.map((t) => {
    const v = deref(t);
    if (v._tag !== 'Objects') {
      return fail(`${name}: every variant must be a struct`);
    }
    return v;
  });
  const options = (annotationsOf(ast)['swiftEnum'] ??
    {}) as SwiftEnumAnnotation;
  const discriminator = discriminatorOf(name, variants);
  const cases: ReadonlyArray<SwiftCase> = variants.map((v) => {
    const tagSig = v.propertySignatures.find(
      (ps) => ps.name === discriminator,
    )!;
    const tag = String((tagSig.type as SchemaAST.Literal).literal);
    const override = annotationsOf(v)['swiftCase'];
    return {
      tag,
      caseName:
        typeof override === 'string'
          ? override
          : tag.charAt(0).toLowerCase() + tag.slice(1),
      fields: v.propertySignatures
        .filter((ps) => ps.name !== discriminator)
        .map((ps) => fieldOf(ps, `${name}.${tag}`, refs)),
      description: descriptionOf(v),
    };
  });
  if (options.unknownTagAs !== undefined && options.unknownCase !== undefined) {
    fail(`${name}: unknownTagAs and unknownCase are exclusive`);
  }
  if (options.unknownCase !== undefined && cases.some((c) => c.caseName === options.unknownCase)) {
    fail(`${name}: unknownCase "${options.unknownCase}" is already a variant`);
  }
  const fallback =
    options.unknownTagAs === undefined
      ? undefined
      : (cases.find((c) => c.tag === options.unknownTagAs) ??
        fail(`${name}: unknownTagAs "${options.unknownTagAs}" is no variant`));
  const unlabeled = (c: SwiftCase) =>
    options.unlabeledSingleValue === true && c.fields.length === 1;

  const lines = [
    ...docLines('', descriptionOf(ast)),
    `public indirect enum ${name}: Decodable, Equatable {`,
  ];
  for (const c of cases) {
    const fieldDocs = c.fields
      .filter((f) => f.description !== undefined)
      .map((f) => `- \`${f.name}\`: ${f.description}`);
    lines.push(
      ...docLines(
        IND,
        [c.description, ...fieldDocs].filter(Boolean).join('\n') || undefined,
      ),
    );
    if (c.fields.length === 0) {
      lines.push(`${IND}case ${ident(c.caseName)}`);
    } else if (unlabeled(c)) {
      lines.push(
        `${IND}case ${ident(c.caseName)}(${declaredType(c.fields[0]!)})`,
      );
    } else {
      lines.push(
        ...call(
          IND,
          `case ${ident(c.caseName)}`,
          c.fields.map((f) => `${ident(f.name)}: ${declaredType(f)}`),
        ),
      );
    }
  }

  if (options.unknownCase !== undefined) {
    lines.push(
      `${IND}/// A tag this app does not know (a newer bundle): it draws nothing.`,
      `${IND}case ${ident(options.unknownCase)}`,
    );
  }

  const keys = [discriminator];
  for (const c of cases) {
    for (const f of c.fields) if (!keys.includes(f.name)) keys.push(f.name);
  }
  lines.push(
    '',
    ...codingKeys(keys),
    '',
    `${IND}public init(from decoder: Decoder) throws {`,
    `${IND}${IND}let c = try decoder.container(keyedBy: CodingKeys.self)`,
    `${IND}${IND}let tag = try c.decode(String.self, forKey: .${discriminator})`,
    `${IND}${IND}switch tag {`,
  );
  const body = (c: SwiftCase): ReadonlyArray<string> => {
    const indent = `${IND}${IND}${IND}`;
    const decodes = c.fields.map(
      (f) => `${indent}let ${ident(f.name)} = ${decodeExpr(f)}`,
    );
    const head = `self = .${ident(c.caseName)}`;
    if (c.fields.length === 0) return [`${indent}${head}`];
    if (unlabeled(c)) {
      return [...decodes, `${indent}${head}(${ident(c.fields[0]!.name)})`];
    }
    return [
      ...decodes,
      ...call(
        indent,
        head,
        c.fields.map((f) => `${f.name}: ${ident(f.name)}`),
      ),
    ];
  };
  for (const c of cases) {
    if (c === fallback) continue;
    lines.push(`${IND}${IND}case ${JSON.stringify(c.tag)}:`, ...body(c));
  }
  lines.push(`${IND}${IND}default:`);
  if (options.unknownCase !== undefined) {
    lines.push(`${IND}${IND}${IND}self = .${ident(options.unknownCase)}`);
  } else if (fallback) {
    lines.push(...body(fallback));
  } else {
    lines.push(
      `${IND}${IND}${IND}throw DecodingError.dataCorruptedError(`,
      `${IND}${IND}${IND}${IND}forKey: .${discriminator},`,
      `${IND}${IND}${IND}${IND}in: c,`,
      `${IND}${IND}${IND}${IND}debugDescription: "Unknown ${name} ${discriminator}: \\(tag)"`,
      `${IND}${IND}${IND})`,
    );
  }
  lines.push(`${IND}${IND}}`, `${IND}}`, '}');
  return lines;
};

/** The Swift source for `types`, in order: each must carry an `identifier`. */
export const generateNativeViewNodesSwift = (options: {
  readonly types: ReadonlyArray<Schema.Top>;
  readonly header: ReadonlyArray<string>;
}): string => {
  const declared = new Set<string>();
  const refs: Refs = new Set();
  const blocks = options.types.map((schema) => {
    const ast = schema.ast;
    const name =
      identifierOf(ast) ?? fail('every generated type needs an identifier');
    declared.add(name);
    if (ast._tag === 'Objects') return generateStruct(name, ast, refs);
    if (ast._tag === 'Union') return generateEnum(name, ast, refs);
    return fail(`${name}: a ${ast._tag} is neither a struct nor an enum`);
  });
  for (const name of refs) {
    if (!declared.has(name)) {
      fail(`${name} is used but not generated (add it to the list)`);
    }
  }
  return [
    ...options.header,
    '',
    blocks.map((b) => b.join('\n')).join('\n\n'),
    '',
  ].join('\n');
};
