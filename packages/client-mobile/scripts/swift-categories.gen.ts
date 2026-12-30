/**
 * Writes `NotificationCategories.swift`, the notification categories a
 * prompt's push can carry and their buttons, from `PUSH_CATEGORIES`
 * (`@laika/shared/push.categories`). `NotificationActions.registerCategories()`
 * registers exactly these; nothing about a category is written by hand in
 * Swift. Plain data, Foundation only, so the macOS app compiles it too.
 */
import type { PushCategory } from '@laika/shared/push.categories';

const swiftString = (s: string): string => JSON.stringify(s);

const fail = (message: string): never => {
  throw new Error(`swift-categories.gen: ${message}`);
};

export const generateNotificationCategoriesSwift = (input: {
  readonly categories: ReadonlyArray<PushCategory>;
  readonly header: ReadonlyArray<string>;
}): string => {
  const seen = new Map<string, string>();
  const categoryIds = new Set<string>();
  for (const c of input.categories) {
    if (categoryIds.has(c.id)) fail(`category ${c.id} twice`);
    categoryIds.add(c.id);
    for (const a of c.actions) {
      // One action id is one button everywhere: a tap names only the action.
      const before = seen.get(a.actionId);
      const shape = JSON.stringify([a.role, a.title, a.foreground, a.destructive]);
      if (before !== undefined && before !== shape) {
        fail(`action ${a.actionId} differs between categories`);
      }
      seen.set(a.actionId, shape);
    }
  }
  const action = (a: PushCategory['actions'][number], indent: string) =>
    [
      `${indent}NotificationCategoryAction(`,
      `${indent}    id: ${swiftString(a.actionId)},`,
      `${indent}    role: ${swiftString(a.role)},`,
      `${indent}    title: ${swiftString(a.title)},`,
      `${indent}    foreground: ${a.foreground},`,
      `${indent}    destructive: ${a.destructive}`,
      `${indent}),`,
    ].join('\n');
  const categories = input.categories
    .map((c) =>
      [
        '        NotificationCategory(',
        `            id: ${swiftString(c.id)},`,
        '            actions: [',
        ...c.actions.map((a) => action(a, '                ')),
        '            ]',
        '        ),',
      ].join('\n'),
    )
    .join('\n');
  return [
    ...input.header,
    '',
    'import Foundation',
    '',
    '/// One button of a notification category.',
    'public struct NotificationCategoryAction: Equatable, Sendable {',
    '    /// The action identifier iOS hands back on a tap.',
    '    public let id: String',
    "    /// The role of the prompt's button it answers.",
    '    public let role: String',
    '    /// What the lock screen shows.',
    '    public let title: String',
    '    /// A tap opens the app; else it answers in the background.',
    '    public let foreground: Bool',
    '    /// Drawn as destructive (red).',
    '    public let destructive: Bool',
    '}',
    '',
    'public struct NotificationCategory: Equatable, Sendable {',
    '    public let id: String',
    '    public let actions: [NotificationCategoryAction]',
    '}',
    '',
    'public enum NotificationCategories {',
    '    public static let all: [NotificationCategory] = [',
    categories,
    '    ]',
    '',
    '    /// The action a tapped button is, in any category; nil for any other identifier.',
    '    public static func action(_ id: String) -> NotificationCategoryAction? {',
    '        for category in all {',
    '            if let found = category.actions.first(where: { $0.id == id }) { return found }',
    '        }',
    '        return nil',
    '    }',
    '}',
    '',
  ].join('\n');
};
