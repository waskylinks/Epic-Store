import React from 'react';
import '../componentStyles/Product.css';
import '../componentStyles/ProductSkeleton.css';

function ProductSkeleton() {
  return (
    <div className="pc-card pc-card--skeleton" aria-hidden="true">
      <div className="pc-image-wrap">
        <div className="sk-pulse sk-image" />
      </div>
      <div className="pc-info">
        <div className="sk-pulse sk-meta" />
        <div className="sk-pulse sk-name" />
        <div className="sk-pulse sk-name sk-name--short" />
        <div className="sk-pulse sk-meta" />
        <div className="sk-pulse sk-price" />
        <div className="pc-footer">
          <div className="sk-pulse sk-stock" />
          <div className="sk-pulse sk-btn" />
        </div>
      </div>
    </div>
  );
}

export default ProductSkeleton;