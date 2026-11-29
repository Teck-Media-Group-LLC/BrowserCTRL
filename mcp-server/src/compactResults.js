const FIND_ELEMENT_KEYS = [
  'id',
  'label',
  'context',
  'matchScore',
  'tag',
  'type',
  'role',
  'href',
  'value',
  'checked',
  'disabled',
  'contentEditable',
  'controlHidden',
  'commandSurface',
  'region',
  'visible',
  'inViewport',
];

function definedEntries(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined && value !== null));
}

export function compactToolResult(toolName, payload, enabled) {
  const elementTool = toolName === 'find_elements' || toolName === 'get_page_elements';
  if (!enabled || !elementTool || !payload || !Array.isArray(payload.elements)) {
    return payload;
  }
  return {
    ...payload,
    ...(toolName === 'find_elements' ? {
      candidateIdRule: 'Use an exact candidate id only to resolve genuine ambiguity; otherwise call the recommended semantic action with query.',
    } : {
      elementIdRule: 'Use an exact element id from this scan, or call a semantic action directly with query.',
    }),
    elements: payload.elements.map((element) => definedEntries({
      ...Object.fromEntries(FIND_ELEMENT_KEYS.map((key) => [key, element[key]])),
      actionTool: element.exactIdAction?.tool || element.actionTool,
    })),
  };
}
