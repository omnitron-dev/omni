// This ES module must execute before any import of Emotion, including the
// default cache created while evaluating a site's custom entry. The normal
// build bundles it into the entry. Prebuilt clients share the same module.
export const hydrateStyles = String.raw`
for (const node of document.head.querySelectorAll("style[data-lumen-ssr][data-emotion]")) {
  let rules;
  try {
    const imports = node.sheet?.cssRules;
    if (imports?.length !== 1 || imports[0].type !== CSSRule.IMPORT_RULE) continue;
    rules = imports[0].styleSheet?.cssRules;
  } catch (error) {
    if (error.name !== "SecurityError") throw error;
    continue;
  }
  if (!rules?.length) continue;
  const local = node.cloneNode(false);
  local.removeAttribute("data-lumen-ssr");
  local.textContent = Array.from(rules, rule => rule.cssText).join("\n");
  node.before(local);
  if (local.sheet?.cssRules.length === rules.length) node.remove();
  else local.remove();
}
`;
