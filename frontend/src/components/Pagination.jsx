import React from 'react';
import '../componentStyles/Pagination.css';
import { useSelector } from 'react-redux';

function Pagination({
  currentPage,
  onPageChange,
  activeClass = 'active',
  nextPageText = 'Next',
  previousPageText = 'Previous',
  firstPageText = '1st',
  lastPageText = 'Last',
}) {
  const { totalPages, products } = useSelector((state) => state.product);
  if (products.length === 0 || totalPages <= 1) return null;

  // Up to two pages on each side of the current one
  const start = Math.max(1, currentPage - 2);
  const end = Math.min(totalPages, currentPage + 2);
  const pageNumbers = Array.from({ length: Math.max(0, end - start + 1) }, (_, i) => start + i);

  const navButton = (label, page) => (
    <button type="button" className="pagination-btn" onClick={() => onPageChange(page)}>
      {label}
    </button>
  );

  return (
    <nav className="pagination" aria-label="Pagination">
      {currentPage > 1 && (
        <>
          {navButton(firstPageText, 1)}
          {navButton(previousPageText, currentPage - 1)}
        </>
      )}

      <div className="pagination-numbers">
        {pageNumbers.map((number) => {
          const isCurrent = number === currentPage;
          return (
            <button
              type="button"
              key={number}
              className={`pagination-btn ${isCurrent ? `active ${activeClass}` : ''}`}
              aria-current={isCurrent ? 'page' : undefined}
              onClick={() => !isCurrent && onPageChange(number)}
            >
              {number}
            </button>
          );
        })}
      </div>

      {currentPage < totalPages && (
        <>
          {navButton(nextPageText, currentPage + 1)}
          {navButton(lastPageText, totalPages)}
        </>
      )}
    </nav>
  );
}

export default Pagination;