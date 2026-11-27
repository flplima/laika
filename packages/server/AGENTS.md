# Code Style Guidelines

The rest of this package's conventions are in [`README.md`](./README.md).

## Template Strings

Start template strings on a new line and indent the content to match the surrounding code structure. Close the template string at the same indentation level as the opening backtick.

Example:

```typescript
// Good - properly indented with content inside
const prompt = `
  The user asked: "${message.content}"

  Here's the current weather data:
  ${JSON.stringify(weatherData, null, 2)}

  Generate a natural response.
`;

// Bad - all content at column 0
const prompt = `The user asked: "${message.content}"

Here's the current weather data:
${JSON.stringify(weatherData, null, 2)}

Generate a natural response.`;
```

## Packages

Always use npm to install or uninstall packages (not yarn or pnpm).
