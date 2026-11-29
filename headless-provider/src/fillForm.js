import { secretGuardsAllowed } from '../../broker/src/sitePatterns.js';
import { resolveElement, isSensitiveAction } from './elements.js';

export async function fillForm(page, args, diagnostics, tabId, cancellation = {}) {
  if (!Array.isArray(args.fields) || args.fields.length < 1 || args.fields.length > 30) return { success: false, code: 'INVALID_ARGS', error: 'fields must contain 1 to 30 fields' };
  const results = [];
  cancellation.progress = () => ({ fieldCount: results.length, failedCount: results.filter(result => !result.ok).length, results: [...results] });
  for (const field of args.fields) {
    if (cancellation.failure) break;
    const id = field?.id || null;
    let handle;
    try {
      const dialog = diagnostics?.dialogFailure(tabId);
      if (dialog) { results.push({ id, ok: false, error: dialog.code, code: dialog.code }); break; }
      const resolved = await resolveElement(page, field || {});
      if (cancellation.failure) break;
      if (resolved.error) {
        const code = args._secretGuards !== undefined ? 'SECRET_ORIGIN_MISMATCH' : resolved.error.code;
        results.push({ id, ok: false, error: code === 'STALE_ELEMENT_ID' ? 'ELEMENT_NOT_FOUND' : code, code, ...(resolved.error.candidates ? { candidates: resolved.error.candidates } : {}) });
        continue;
      }
      const { locator, element } = resolved;
      if (isSensitiveAction(element.label) && args.confirmSensitive !== true) {
        results.push({ id: element.id, ok: false, error: 'SENSITIVE_ACTION_REQUIRES_CONFIRMATION', code: 'SENSITIVE_ACTION_REQUIRES_CONFIRMATION' });
        continue;
      }
      let target = locator;
      if (args._secretGuards !== undefined) {
        try {
          handle = await locator.elementHandle();
          const frame = await handle?.ownerFrame();
          if (!frame || !secretGuardsAllowed(args._secretGuards, frame.url()).ok) throw new Error('unverified');
          target = handle;
        } catch {
          results.push({ id: element.id, ok: false, error: 'SECRET_ORIGIN_MISMATCH', code: 'SECRET_ORIGIN_MISMATCH' });
          continue;
        }
      }
      if (cancellation.failure) break;
      if (typeof field.checked === 'boolean' && (['checkbox', 'radio'].includes(element.type) || ['checkbox', 'radio', 'switch'].includes(element.role))) {
        await target.setChecked(field.checked, { timeout: args.timeoutMs || 10_000 });
        results.push({ id: element.id, ok: true, checked: field.checked });
      } else if (element.tag === 'select') {
        const want = String(field.value ?? '');
        const option = await target.evaluate((node, value) => [...node.options].find(option => option.value === value || option.label === value || option.text.trim() === value)?.value, want);
        if (cancellation.failure) break;
        if (option === undefined) throw new Error('No option matching "' + want.slice(0, 80) + '"');
        const selected = await target.selectOption({ value: option }, { timeout: args.timeoutMs || 10_000 });
        results.push({ id: element.id, ok: true, value: selected[0] });
      } else if (['input', 'textarea'].includes(element.tag) || element.role === 'textbox' || element.contentEditable) {
        const previous = field.mode === 'append' ? await target.evaluate(node => 'value' in node ? node.value : node.textContent) : '';
        if (cancellation.failure) break;
        const value = String(previous || '') + String(field.value ?? '');
        await target.fill(value, { timeout: args.timeoutMs || 10_000 });
        results.push({ id: element.id, ok: true, value });
      } else throw new Error('Element <' + element.tag + '> is not fillable');
    } catch (error) {
      results.push({ id, ok: false, error: String(error.message || error).slice(0, 200), ...(error.code ? { code: error.code } : {}) });
    } finally { await handle?.dispose(); }
  }
  const failedCount = results.filter(result => !result.ok).length;
  return { success: failedCount === 0, fieldCount: results.length, failedCount, results };
}
