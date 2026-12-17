import React from "react";
import { FiRotateCcw } from "react-icons/fi";
import { locale } from "../../utils";
import { previewRanges } from "../../uiLayout";

const PreviewSizeSlider = ({ target, label, value, onChange }) => {
  const { min, max, initial } = previewRanges[target];
  const reset = locale.settingsColorReset + " (" + initial + " px)";
  return (
    <div className="settings-layout-scale preview-size-slider">
      <span className="settings-layout-scale-label">{label}</span>
      <input type="range" min={min} max={max} value={value} aria-label={label}
        aria-valuetext={value + " px"} onChange={(event) => onChange(Number(event.target.value))} />
      <span className="settings-layout-scale-value">{value} px</span>
      <button type="button" className="settings-layout-icon-btn" title={reset} aria-label={reset}
        disabled={value === initial} onClick={() => onChange(initial)}>
        <FiRotateCcw size={11} />
      </button>
    </div>
  );
};

export default PreviewSizeSlider;
