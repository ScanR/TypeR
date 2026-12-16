// The walkthrough marks What's New as seen on first launch. Only returning
// users with a pending What's New tour skip the entire session.
export const studioPromoDelay = (knownUser, whatsNewPending, off) => {
  if (off === true) return null;
  if (!knownUser) return 30000;
  return whatsNewPending ? null : 5000;
};

// Load the campaign in parallel with the countdown. Hiding the panel or
// opening a modal also invalidates a timer still waiting on a slow request.
export const waitForStudioPromo = ({ delay, data }, show) => {
  let timer;
  const reset = () => {
    clearTimeout(timer);
    timer = null;
  };
  const cancel = () => {
    reset();
    document.removeEventListener("visibilitychange", restart);
  };
  const restart = () => {
    reset();
    if (document.hidden) return;
    timer = setTimeout(async () => {
      const current = timer;
      const promo = await data;
      if (current !== timer || document.hidden) return;
      cancel();
      if (promo) show(promo);
    }, delay);
  };
  document.addEventListener("visibilitychange", restart);
  restart();
  return cancel;
};
