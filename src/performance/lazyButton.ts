/** Initialize an optional tool on its first user action, then replay that action.
 * Failed imports remain retryable. Concurrent clicks share the pending work.
 */
export function bindLazyButton(button: HTMLElement | null, load: () => Promise<void>, allowed: () => boolean = () => true) {
  if (!button) return;
  let pending = false;
  const open = async (event: Event) => {
    if (!allowed() || pending) {
      event.stopImmediatePropagation();
      return;
    }
    event.stopImmediatePropagation();
    pending = true;
    button.setAttribute('aria-busy', 'true');
    try {
      await load();
      button.removeEventListener('click', open, true);
      if (allowed()) button.click();
    } catch (error) {
      console.error('Unable to load optional map tool:', error);
      window.alert('Không tải được chức năng. Vui lòng thử lại.');
    } finally {
      button.removeAttribute('aria-busy');
      pending = false;
    }
  };
  button.addEventListener('click', open, true);
}
