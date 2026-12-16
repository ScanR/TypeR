import { readStorage, writeToStorage } from "./utils";
import { STUDIO_PROMO_OFF_KEY } from "./studioPromo";

// Existing installations have no pending second launch. The walkthrough
// already records notFirstTime, so only new users need this one extra bit.
export const canStartStudioPromo = (knownUser, whatsNewPending) => {
  if (!knownUser) {
    writeToStorage({ studioPromoSkipNext: true });
    return false;
  }
  if (readStorage("studioPromoSkipNext") === true) {
    writeToStorage({ studioPromoSkipNext: false });
    return false;
  }
  return !whatsNewPending && readStorage(STUDIO_PROMO_OFF_KEY) !== true;
};

// Count only uninterrupted time with the panel visible. The caller cancels
// this wait whenever another modal opens.
export const waitForStudioPromo = (show) => {
  let timer;
  const cancel = () => {
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", restart);
  };
  const restart = () => {
    clearTimeout(timer);
    if (!document.hidden) timer = setTimeout(() => {
      cancel();
      show();
    }, 5000);
  };
  document.addEventListener("visibilitychange", restart);
  restart();
  return cancel;
};
