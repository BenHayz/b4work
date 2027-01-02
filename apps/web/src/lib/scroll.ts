/**
 * Scrolls an element horizontally inside its immediate overflowing container without touching
 * `<main>` or any vertical scroll ancestor.
 */
export function scrollIntoHorizontalView(element: HTMLElement | null): void {
  const container = element?.parentElement;
  if (!element || !container || container.scrollWidth <= container.clientWidth) return;
  const elementRect = element.getBoundingClientRect();
  const containerRect = container.getBoundingClientRect();
  const target =
    container.scrollLeft +
    (elementRect.left - containerRect.left) -
    (container.clientWidth - elementRect.width) / 2;
  const maxScroll = Math.max(0, container.scrollWidth - container.clientWidth);
  container.scrollLeft = Math.max(0, Math.min(maxScroll, target));
}
