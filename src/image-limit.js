// Предел DSH для одной картинки, если адаптер модели не назвал свой.
const DEFAULT_MAX_BYTES = 1024 * 1024;

/**
 * dsh-codex 0.3.2 собран под DSH 0.2 и передаёт вместо предела размера NaN, поэтому DSH 0.3 отвергает любую картинку.
 * Подставляет обычный предел. Возвращает функцию, которая убирает подстановку.
 */
export function fixImageLimit(attachments) {
  const original = attachments.readImageRequest;
  attachments.readImageRequest = function readImageRequest(image, target, signal) {
    const fixed = Number.isNaN(target.maxImageBytes)
      ? { ...target, maxImageBytes: DEFAULT_MAX_BYTES, imageTargetBytes: DEFAULT_MAX_BYTES }
      : target;
    return original.call(this, image, fixed, signal);
  };
  return () => { attachments.readImageRequest = original; };
}
