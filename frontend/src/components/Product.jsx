import { useState, useCallback } from 'react';
import '../componentStyles/Product.css';
import { Link, useNavigate } from 'react-router-dom';
import { useDispatch, useSelector } from 'react-redux';
import { addToWishlist, removeFromWishlist } from '../features/products/wishlistSlice';
import { trackWishlistAnalytics } from '../features/products/productSlice';
import { addItemsToCart } from '../features/cart/cartSlice';
import { toast } from 'react-toastify';
import { FiEye, FiShoppingCart } from 'react-icons/fi';
import { FaHeart, FaRegHeart } from 'react-icons/fa';

const formatPrice = (amount, currency = 'USD') =>
  new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: ['USD', 'EUR', 'GBP', 'NGN'].includes(currency) ? currency : 'USD',
    minimumFractionDigits: 2,
  }).format(amount);

const getPrimaryImage = (product) => {
  const arr = product.images || product.image || [];
  const primary = arr.find((img) => img.isPrimary) || arr[0];
  return { url: primary?.url || '/placeholder-product.png', alt: primary?.alt || product.name };
};

const getStock = (product) => product.inventory?.stock ?? product.stock ?? 0;

// A sale price only counts when it is below the regular price
const resolveSalePrice = (product, regular) => {
  const sale = product.pricing?.sale;
  return sale != null && sale < regular ? sale : null;
};

const resolveStockState = (product) => {
  const status = product.inventory?.status;
  if (status === 'Discontinued') return 'discontinued';
  if (status === 'OutOfStock' || getStock(product) === 0) return 'out';
  if (status === 'LowStock') return 'low';
  return 'in';
};

function Product({ product, hideNewBadge = false, onQuickAdd, showQuickActions = true }) {
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const [cartLoading, setCartLoading] = useState(false);
  const { items: wishlistItems, itemLoading } = useSelector((s) => s.wishlist);
  const { isAuthenticated } = useSelector((s) => s.user);

  // Wishlist items can be populated ({ product: { _id } }) or plain ids
  const isInWishlist = wishlistItems.some(
    (item) => (item.product?._id || item.product) === product?._id
  );

  const handleWishlistToggle = useCallback(async () => {
    if (!isAuthenticated) {
      toast.info('Please login to add items to wishlist', { position: 'top-center', autoClose: 2000 });
      navigate('/login');
      return;
    }
    try {
      if (isInWishlist) {
        await dispatch(removeFromWishlist(product._id)).unwrap();
      } else {
        await dispatch(addToWishlist(product._id)).unwrap();
        dispatch(trackWishlistAnalytics({ id: product._id, increment: true }));
      }
    } catch {
      // Silent on purpose: only cart errors are surfaced
    }
  }, [isAuthenticated, isInWishlist, product, dispatch, navigate]);

  const handleQuickAdd = useCallback(async () => {
    if (onQuickAdd) {
      onQuickAdd(product._id);
      return;
    }
    try {
      setCartLoading(true);
      await dispatch(addItemsToCart({ id: product._id, quantity: 1 })).unwrap();
      toast.success('Added to cart', { position: 'top-center', autoClose: 2000 });
    } catch (err) {
      toast.error(err?.message || 'Could not add to cart', { position: 'top-center', autoClose: 3000 });
    } finally {
      setCartLoading(false);
    }
  }, [onQuickAdd, product, dispatch]);

  if (!product) return null;

  const currency = product.pricing?.currency || 'USD';
  const regular = product.pricing?.regular || product.price || 0;
  const salePrice = resolveSalePrice(product, regular);
  const discount = salePrice != null ? Math.round(((regular - salePrice) / regular) * 100) : 0;
  const image = getPrimaryImage(product);
  const stockState = resolveStockState(product);
  const isAddable = stockState === 'in' || stockState === 'low';
  const productUrl = product.slug ? `/products/${product.slug}` : `/product/${product._id}`;
  const rating = Number(product.ratings) || 0;
  const wishLabel = isInWishlist ? 'Remove from wishlist' : 'Save to wishlist';
  const stockLabel = {
    in: 'In Stock',
    low: `Only ${getStock(product)} left`,
    out: 'Out of Stock',
    discontinued: 'Discontinued',
  }[stockState];

  const badges = [
    discount > 0 && ['discount', `−${discount}%`],
    product.isNewArrival && !hideNewBadge && ['new', 'New'],
    product.isFeatured && ['featured', 'Featured'],
    product.isBestseller && ['bestseller', 'Bestseller'],
    stockState === 'out' && ['soldout', 'Sold Out'],
    stockState === 'discontinued' && ['discontinued', 'Discontinued'],
  ].filter(Boolean);

  return (
    <div className="pc-link">
      <article className="pc-card">
        <div className="pc-image-wrap">
          <img src={image.url} alt={image.alt} className="pc-image" loading="lazy" decoding="async" />

          <div className="pc-badges">
            {badges.map(([type, label]) => (
              <span key={type} className={`pc-badge pc-badge--${type}`}>{label}</span>
            ))}
          </div>

          {showQuickActions && (
            <div className="pc-actions" role="group" aria-label="Quick actions">
              <button
                type="button"
                className="pc-action-btn"
                onClick={() => navigate(productUrl)}
                title="View details"
                aria-label="View product details"
              >
                <FiEye aria-hidden="true" />
              </button>
              <button
                type="button"
                className={`pc-action-btn ${isInWishlist ? 'pc-action-btn--wish-active' : ''}`}
                onClick={handleWishlistToggle}
                disabled={itemLoading[product._id] || false}
                title={wishLabel}
                aria-label={wishLabel}
                aria-pressed={isInWishlist}
              >
                {isInWishlist ? <FaHeart aria-hidden="true" /> : <FaRegHeart aria-hidden="true" />}
              </button>
            </div>
          )}
        </div>

        <div className="pc-info">
          <div className="pc-meta">
            {product.brand && <span className="pc-brand">{product.brand}</span>}
            <span className="pc-category">{product.category}</span>
          </div>

          {/* This link stretches over the whole card */}
          <h3 className="pc-name">
            <Link to={productUrl} className="pc-name-link">{product.name}</Link>
          </h3>

          <div className="pc-rating" role="img" aria-label={`Rated ${rating} out of 5`}>
            {[0, 1, 2, 3, 4].map((i) => (
              <span key={i} className={`pc-star ${i < Math.floor(rating) ? 'pc-star--filled' : ''}`}>★</span>
            ))}
            <span className="pc-review-count">({product.numOfReviews || 0})</span>
          </div>

          <div className="pc-price">
            {salePrice != null ? (
              <>
                <span className="pc-price-sale">{formatPrice(salePrice, currency)}</span>
                <span className="pc-price-regular">{formatPrice(regular, currency)}</span>
              </>
            ) : (
              <span className="pc-price-current">{formatPrice(regular, currency)}</span>
            )}
          </div>

          <div className="pc-footer">
            <span className={`pc-stock pc-stock--${stockState}`}>{stockLabel}</span>
            {isAddable && (
              <button
                type="button"
                className="pc-cart-btn"
                onClick={handleQuickAdd}
                disabled={cartLoading}
                aria-label={`Add ${product.name} to cart`}
              >
                {cartLoading ? (
                  <span className="pc-spinner" aria-hidden="true" />
                ) : (
                  <>
                    <FiShoppingCart aria-hidden="true" />
                    <span>Add</span>
                  </>
                )}
              </button>
            )}
          </div>
        </div>
      </article>
    </div>
  );
}

export default Product;