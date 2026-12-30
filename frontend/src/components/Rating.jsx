import React, { useState } from 'react';
import '../componentStyles/Rating.css';
import { FaStar, FaRegStar } from 'react-icons/fa';

function Rating({ value, onRatingChange, disabled }) {
  const [hover, setHover] = useState(0);
  const [selected, setSelected] = useState(value || 0);
  const [prevValue, setPrevValue] = useState(value);

  // Follow the value prop when it loads or resets
  if (value !== prevValue) {
    setPrevValue(value);
    setSelected(value || 0);
  }

  const shown = disabled ? value || 0 : hover || selected;

  const select = (rating) => {
    setSelected(rating);
    onRatingChange?.(rating);
  };

  return (
    <div
      className="rating"
      role="group"
      aria-label={disabled ? `Rated ${value || 0} out of 5` : 'Choose a rating'}
      onMouseLeave={() => setHover(0)}
    >
      {[1, 2, 3, 4, 5].map((i) => (
        <button
          type="button"
          key={i}
          className={`star ${i <= shown ? 'filled' : ''}`}
          disabled={disabled}
          aria-label={`${i} star${i > 1 ? 's' : ''}`}
          aria-pressed={disabled ? undefined : i === selected}
          onMouseEnter={() => setHover(i)}
          onClick={() => select(i)}
        >
          {i <= shown ? <FaStar aria-hidden="true" /> : <FaRegStar aria-hidden="true" />}
        </button>
      ))}
    </div>
  );
}

export default Rating;