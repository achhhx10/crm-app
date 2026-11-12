/** Aigency card landing animation, inspired by the reference video.
 * Depends on GSAP: npm install gsap
 * Call after the dashboard cards mount. Call the returned function when unmounting.
 * Each animated card needs `data-aigency-card`.
 */
import { gsap } from "gsap";

export function animateAigencyDashboard(root: HTMLElement): () => void {
  if (typeof window === "undefined") return () => {};
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return () => {};

  const context = gsap.context(() => {
    const cards = gsap.utils.toArray<HTMLElement>("[data-aigency-card]");
    if (!cards.length) return;
    gsap.fromTo(
      cards,
      { autoAlpha: 0, y: 26, scale: 0.985 },
      {
        autoAlpha: 1,
        y: 0,
        scale: 1,
        duration: 0.75,
        stagger: 0.06,
        ease: "expo.out",
        clearProps: "transform,opacity,visibility",
        overwrite: "auto",
      },
    );
  }, root);

  return () => context.revert();
}
