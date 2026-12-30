import React, { useState, useEffect, useRef, useTransition } from 'react';
import '../componentStyles/Navbar.css';
import { Link, useNavigate, useLocation } from 'react-router-dom';
import {
  Search as SearchIcon,
  ShoppingCart as ShoppingCartIcon,
  PersonAdd as PersonAddIcon,
  Close as CloseIcon,
  Menu as MenuIcon,
  FavoriteBorder as FavoriteIcon,
  LocalOffer as OfferIcon,
  Storefront as StorefrontIcon,
  Person as PersonIcon,
  ShoppingBag as OrdersIcon,
  Dashboard as DashboardIcon,
  Logout as LogoutIcon,
  KeyboardArrowDown as ArrowDownIcon,
  AssignmentReturn as ReturnsIcon,
  DarkModeOutlined as MoonIcon,
  LightModeOutlined as SunIcon,
} from '@mui/icons-material';
import { useSelector, useDispatch } from 'react-redux';
import { logout, removeSuccess } from '../features/products/userSlice';
import { checkNewDiscounts, clearNewDiscountDot } from '../features/discount/discountSlice';
import { toast } from 'react-toastify';

// Saved choice first, otherwise the OS preference
const getInitialTheme = () => {
  try {
    const saved = localStorage.getItem('theme');
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // Storage blocked: fall through to the OS preference
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
};

// Applied on import, before the navbar first renders
document.documentElement.dataset.theme = getInitialTheme();

const getUserDisplayName = (user) => {
  if (!user) return 'User';
  const firstName = user.firstName?.trim() || '';
  const lastName  = user.lastName?.trim()  || '';
  if (firstName && lastName) return `${firstName} ${lastName}`;
  if (firstName) return firstName;
  if (user.fullName && user.fullName !== 'User') return user.fullName;
  if (user.email) {
    const emailUsername = user.email.split('@')[0];
    return emailUsername.charAt(0).toUpperCase() +
      emailUsername.slice(1).replace(/[._-]/g, ' ');
  }
  return 'User';
};

const getUserAvatar = (user) => {
  if (!user) return './images/profile.webp';
  if (user.avatar && typeof user.avatar === 'object' && user.avatar.url)
    return user.avatar.url;
  if (user.avatar && typeof user.avatar === 'string') return user.avatar;
  return './images/profile.webp';
};

const NotificationDot = () => (
  <span className="nb-notif-dot" aria-label="New discounts available" />
);

function Navbar() {
  const [isMenuOpen,        setIsMenuOpen]        = useState(false);
  const [isSearchOpen,      setIsSearchOpen]       = useState(false);
  const [searchQuery,       setSearchQuery]        = useState('');
  const [isScrolled,        setIsScrolled]         = useState(false);
  const [isProfileMenuOpen, setIsProfileMenuOpen]  = useState(false);
  const [theme,             setTheme]              = useState(
    () => document.documentElement.dataset.theme || 'light'
  );
  const isDark = theme === 'dark';

  // [FIX] Derive wishlist badge count from items.length, not the separate
  // `count` field. `count` is only updated by getWishlist() round-trips, so
  // it lags behind instant add/remove actions that update `items` directly.
  // items.length is always accurate because the slice pushes/filters it on
  // every addToWishlist.fulfilled and removeFromWishlist.fulfilled.
  const { items: wishlistItems }           = useSelector((state) => state.wishlist);
  const wishlistCount                      = wishlistItems.length;

  const { isAuthenticated, user, loading } = useSelector((state) => state.user);
  const { cartItems }                      = useSelector((state) => state.cart);
  const { hasNewDiscount }                 = useSelector((state) => state.userDiscount);

  const navigate       = useNavigate();
  const location       = useLocation();
  const dispatch       = useDispatch();
  const profileMenuRef = useRef(null);

  // [FIX] Track the previous location key to detect genuine navigations.
  // When the location key changes we schedule the UI reset through
  // startTransition, which marks the setState calls as non-urgent (transition)
  // updates.  React batches them together in a single low-priority render
  // instead of firing synchronous cascading renders, satisfying the
  // react-hooks/set-state-in-effect rule while preserving the intent of
  // "close every overlay whenever the route changes".
  const prevLocationKeyRef = useRef(location.key);
  const [, startTransition] = useTransition();

  useEffect(() => {
    if (prevLocationKeyRef.current === location.key) return;
    prevLocationKeyRef.current = location.key;

    startTransition(() => {
      setIsMenuOpen(false);
      setIsSearchOpen(false);
      setIsProfileMenuOpen(false);
    });
  }, [location.key]);

  useEffect(() => {
    if (!isAuthenticated) return;

    dispatch(checkNewDiscounts());

    const interval = setInterval(() => {
      dispatch(checkNewDiscounts());
    }, 30 * 1000);

    return () => clearInterval(interval);
  }, [isAuthenticated, dispatch]);

  useEffect(() => {
    if (location.pathname === '/my-discounts' && hasNewDiscount) {
      dispatch(clearNewDiscountDot());
    }
  }, [location.pathname, hasNewDiscount, dispatch]);

  useEffect(() => {
    const handleScroll = () => setIsScrolled(window.scrollY > 20);
    window.addEventListener('scroll', handleScroll);
    return () => window.removeEventListener('scroll', handleScroll);
  }, []);

  useEffect(() => {
    const handleClickOutside = (event) => {
      if (profileMenuRef.current && !profileMenuRef.current.contains(event.target))
        setIsProfileMenuOpen(false);
    };
    if (isProfileMenuOpen)
      document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isProfileMenuOpen]);

  useEffect(() => {
    document.body.style.overflow = isMenuOpen ? 'hidden' : 'unset';
    return () => { document.body.style.overflow = 'unset'; };
  }, [isMenuOpen]);

  const toggleTheme = () => {
    const next = isDark ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem('theme', next);
    } catch {
      // Storage blocked: the theme still applies for this visit
    }
    setTheme(next);
  };

  const toggleSearch = () => {
    setIsSearchOpen((prev) => !prev);
    if (!isSearchOpen)
      setTimeout(() => document.querySelector('.nb-search-input')?.focus(), 100);
  };

  const toggleMenu        = () => setIsMenuOpen((prev) => !prev);
  const toggleProfileMenu = () => setIsProfileMenuOpen((prev) => !prev);

  const handleSearchSubmit = (e) => {
    e.preventDefault();
    if (searchQuery.trim()) {
      navigate(`/products?keyword=${encodeURIComponent(searchQuery.trim())}`);
      setSearchQuery('');
      setIsSearchOpen(false);
    }
  };

  const handleSearchKeyDown = (e) => {
    if (e.key === 'Enter') handleSearchSubmit(e);
  };

  const handleLogout = () => {
    dispatch(logout())
      .unwrap()
      .then(() => {
        toast.success('Logout Successfully', { position: 'top-center', autoClose: 2000 });
        dispatch(removeSuccess());
        setIsProfileMenuOpen(false);
        navigate('/login');
      })
      .catch((error) => {
        toast.error(error?.message || 'Logout Failed', { position: 'top-center', autoClose: 2000 });
      });
  };

  const navLinks = [
    { path: '/',             label: 'Home'         },
    { path: '/products',     label: 'Shop'         },
    { path: '/new-arrivals', label: 'New Arrivals' },
    { path: '/categories',   label: 'Categories'   },
    { path: '/sale',         label: 'Sale', highlight: true },
    { path: '/about-us',     label: 'About'        },
    { path: '/contact-us',   label: 'Contact'      },
  ];

  const profileMenuOptions = [
    ...(user?.role === 'admin' || user?.role === 'superAdmin'
      ? [{ name: 'Admin Dashboard', icon: <DashboardIcon />, action: () => navigate('/admin/dashboard') }]
      : []),
    { name: 'Account',                    icon: <PersonIcon />,       action: () => navigate('/profile') },
    { name: `Cart (${cartItems.length})`, icon: <ShoppingCartIcon />, action: () => navigate('/cart'), badge: cartItems.length },
    { name: 'Orders',                     icon: <OrdersIcon />,       action: () => navigate('/orders/user') },
    {
      name:      'Coupons',
      icon:      <OfferIcon />,
      action:    () => navigate('/my-discounts'),
      hasNewDot: hasNewDiscount,
    },
    { name: 'Refunds & Returns', icon: <ReturnsIcon />, action: () => navigate('/my-refunds-returns') },
    { name: 'Logout',            icon: <LogoutIcon />,  action: handleLogout, isDanger: true },
  ];

  return (
    <nav className={`nb-navbar ${isScrolled ? 'nb-scrolled' : ''}`}>
      <div className="nb-navbar-container">

        {/* ── Logo ─────────────────────────────────────────────────────── */}
        <div className="nb-navbar-logo">
          <Link to="/" onClick={() => setIsMenuOpen(false)}>
            <StorefrontIcon className="nb-logo-icon" />
            <span className="nb-logo-text">
              Epic <span className="nb-logo-accent">Store</span>
            </span>
          </Link>
        </div>

        {/* ── Desktop Navigation Links ──────────────────────────────────── */}
        <div className={`nb-navbar-links ${isMenuOpen ? 'nb-active' : ''}`}>
          <div className="nb-mobile-menu-header">
            <button className="nb-mobile-close" onClick={toggleMenu}>
              <CloseIcon />
            </button>
          </div>

          <ul>
            {navLinks.map((link) => (
              <li key={link.path}>
                <Link
                  to={link.path}
                  className={`nb-nav-link ${link.highlight ? 'nb-highlight' : ''} ${
                    location.pathname === link.path ? 'nb-active' : ''
                  }`}
                  onClick={() => setIsMenuOpen(false)}
                >
                  {link.label}
                  {link.highlight && <OfferIcon className="nb-sale-icon" />}
                </Link>
              </li>
            ))}
          </ul>

          {/* ── Mobile Menu Footer ──────────────────────────────────────── */}
          <div className="nb-mobile-menu-footer">
            {!isAuthenticated ? (
              <Link to="/register" className="nb-mobile-auth-btn" onClick={() => setIsMenuOpen(false)}>
                <PersonAddIcon /> Sign Up / Login
              </Link>
            ) : (
              <div className="nb-mobile-user-section">
                <div className="nb-mobile-user-header">
                  <div className="nb-mobile-user-info">
                    <div className="nb-mobile-profile-wrapper">
                      <img
                        src={getUserAvatar(user)}
                        alt={getUserDisplayName(user)}
                        className="nb-mobile-profile-img"
                        onError={(e) => { e.target.src = './images/profile.webp'; }}
                      />
                    </div>
                    <div className="nb-mobile-user-details">
                      <span className="nb-mobile-user-name">{getUserDisplayName(user)}</span>
                      <span className="nb-mobile-user-email">{user?.email}</span>
                    </div>
                  </div>
                </div>
                <div className="nb-mobile-menu-actions">
                  {profileMenuOptions.map((option, index) => (
                    <button
                      key={index}
                      className={`nb-mobile-menu-action ${option.isDanger ? 'nb-danger' : ''}`}
                      onClick={() => { option.action(); setIsMenuOpen(false); }}
                    >
                      <span className="nb-mobile-icon-wrap">
                        {option.icon}
                      </span>
                      <span>{option.name}</span>
                      {option.badge > 0 && (
                        <span className="nb-mobile-action-badge">{option.badge}</span>
                      )}
                      {option.hasNewDot && <NotificationDot />}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* ── Right Side Icons ──────────────────────────────────────────── */}
        <div className="nb-navbar-icons">

          {/* Search */}
          <div className={`nb-search-container ${isSearchOpen ? 'nb-active' : ''}`}>
            <div className="nb-search-form">
              <input
                type="text"
                placeholder="Search products..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={handleSearchKeyDown}
                className={`nb-search-input ${isSearchOpen ? 'nb-active' : ''}`}
              />
              <button type="button" className="nb-search-toggle" onClick={toggleSearch}>
                {isSearchOpen ? <CloseIcon fontSize="small" /> : <SearchIcon fontSize="small" />}
              </button>
            </div>
          </div>

          {/* Theme Toggle */}
          <button
            type="button"
            className="nb-icon-link nb-theme-toggle"
            onClick={toggleTheme}
            aria-label={`Switch to ${isDark ? 'light' : 'dark'} mode`}
          >
            {isDark ? <SunIcon className="nb-icon" /> : <MoonIcon className="nb-icon" />}
            <span className="nb-icon-label">{isDark ? 'Light' : 'Dark'}</span>
          </button>

          {/* Wishlist */}
          <Link to="/wishlist" className="nb-icon-link nb-wishlist-link">
            <div className="nb-cart-container">
              <FavoriteIcon className="nb-icon" />
              {wishlistCount > 0 && <span className="nb-cart-badge">{wishlistCount}</span>}
            </div>
            <span className="nb-icon-label">Wishlist</span>
          </Link>

          {/* Cart */}
          <Link to="/cart" className="nb-icon-link nb-cart-link">
            <div className="nb-cart-container">
              <ShoppingCartIcon className="nb-icon" />
              {cartItems.length > 0 && <span className="nb-cart-badge">{cartItems.length}</span>}
            </div>
            <span className="nb-icon-label">Cart</span>
          </Link>

          {/* User Profile or Register */}
          {!isAuthenticated ? (
            <Link to="/register" className="nb-icon-link nb-register-link">
              <PersonAddIcon className="nb-icon" />
              <span className="nb-icon-label">Sign In</span>
            </Link>
          ) : (
            <div className="nb-profile-dropdown" ref={profileMenuRef}>
              <button
                className={`nb-profile-trigger ${isProfileMenuOpen ? 'nb-active' : ''}`}
                onClick={toggleProfileMenu}
                disabled={loading}
              >
                <div className="nb-profile-img-wrapper">
                  <img
                    src={getUserAvatar(user)}
                    alt={getUserDisplayName(user)}
                    className="nb-profile-img"
                    onError={(e) => { e.target.src = './images/profile.webp'; }}
                  />
                  {hasNewDiscount && (
                    <span className="nb-profile-trigger-dot" aria-label="New discounts available" />
                  )}
                </div>
                <ArrowDownIcon className={`nb-profile-arrow ${isProfileMenuOpen ? 'nb-open' : ''}`} />
              </button>

              {isProfileMenuOpen && !loading && (
                <div className="nb-profile-menu">
                  <div className="nb-profile-menu-header">
                    <div className="nb-profile-menu-avatar-wrapper">
                      <img
                        src={getUserAvatar(user)}
                        alt={getUserDisplayName(user)}
                        className="nb-profile-menu-avatar-img"
                        onError={(e) => { e.target.src = './images/profile.webp'; }}
                      />
                    </div>
                    <div className="nb-profile-menu-info">
                      <span className="nb-profile-menu-name">{getUserDisplayName(user)}</span>
                      <span className="nb-profile-menu-email">{user?.email}</span>
                    </div>
                  </div>
                  <div className="nb-profile-menu-divider" />
                  <div className="nb-profile-menu-options">
                    {profileMenuOptions.map((option, index) => (
                      <button
                        key={index}
                        className={`nb-profile-menu-option ${option.isDanger ? 'nb-danger' : ''}`}
                        onClick={option.action}
                      >
                        <span className="nb-menu-option-icon-wrap">
                          {option.icon}
                        </span>
                        <span>{option.name}</span>
                        {option.badge > 0 && (
                          <span className="nb-profile-option-badge">{option.badge}</span>
                        )}
                        {option.hasNewDot && <NotificationDot />}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Hamburger Menu */}
          <button className="nb-hamburger" onClick={toggleMenu} aria-label="Toggle menu">
            {isMenuOpen ? <CloseIcon className="nb-icon" /> : <MenuIcon className="nb-icon" />}
          </button>
        </div>
      </div>

      {isMenuOpen && <div className="nb-overlay" onClick={toggleMenu} />}
    </nav>
  );
}

export default Navbar;