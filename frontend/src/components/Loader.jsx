import React from 'react';
import '../componentStyles/Loader.css';

// `type` is no longer needed; existing <Loader type="..." /> calls still work
function Loader({ size = 'md' }) {
  return (
    <div className="loader-container" role="status" aria-label="Loading">
      <svg className={`loader loader--${size}`} viewBox="0 0 50 50" aria-hidden="true">
        <circle className="loader__track" cx="25" cy="25" r="20" />
        <circle className="loader__arc" cx="25" cy="25" r="20" pathLength="100" />
      </svg>
    </div>
  );
}

export default Loader;