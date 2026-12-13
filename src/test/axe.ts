import axe from 'axe-core';

/**
 * Runs axe-core against the rendered DOM (default: the whole document, so
 * portalled dialogs and popovers are included) and returns the violations as
 * readable lines, e.g. `critical button-name: <button …>`.
 *
 * jsdom has no layout or paint, so rules that need them are off:
 * `color-contrast` (checked in the browser instead, see AGENTS.md) and
 * `region` (pages render without the app's footer in tests).
 */
export async function axeViolations(root: Element | Document = document): Promise<string[]> {
  // index.html declares the language; jsdom's blank document does not.
  if (!document.documentElement.lang) document.documentElement.lang = 'en';
  const results = await axe.run(root, {
    resultTypes: ['violations'],
    rules: {
      'color-contrast': { enabled: false },
      region: { enabled: false },
    },
  });
  return results.violations.flatMap((violation) =>
    violation.nodes.map((node) => `${violation.impact} ${violation.id}: ${node.html.slice(0, 160)}`),
  );
}
