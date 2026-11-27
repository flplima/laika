// Suppress test warnings
const originalConsoleWarn = console.warn;

console.warn = function (...args) {
  const message = args[0];
  if (
    typeof message === "string" &&
    message.includes("superagent: double callback bug")
  ) {
    return;
  }
  return originalConsoleWarn.apply(console, args);
};
