
interface CoinIconProps {
  symbol: string;
  size?: number;
}

// Beautiful high-fidelity SVG paths for popular cryptocurrencies
export function CoinIcon({ symbol, size = 20 }: CoinIconProps) {
  const clean = symbol.replace(/USDT|BUSD|PERP|USD/g, '').toUpperCase().trim();

  // Return custom beautiful SVGs for major coins
  if (clean === 'BTC') {
    return (
      <svg width={size} height={size} viewBox="0 0 32 32" fill="none" xmlns="http://www.w3.org/2000/svg" style={{ verticalAlign: 'middle' }}>
        <circle cx="16" cy="16" r="16" fill="#F7931A" />
        <path d="M22.5 14.1c.3-2.1-1.3-3.2-3.5-4l.7-2.9-1.8-.4-.7 2.8c-.5-.1-1-.2-1.5-.3l.7-2.9-1.8-.4-.7 2.9c-.4-.1-.8-.2-1.2-.2l-2.4-.6-.5 2 1.3.3c.7.2.8.5.8.8l-.8 3.2c.1 0 .1.1.2.1l-.2-.1-.1.1-1.1 4.5c-.1.2-.3.6-.9.4l-1.3-.3-.9 2.1 2.3.6c.4.1.9.2 1.4.3l-.7 3 1.8.4.7-2.9c.5.1.9.2 1.4.3l-.7 2.9 1.8.4.7-3c3 .6 5.3.3 6.2-2.4.8-2.2-.1-3.4-1.7-4.2 1.2-.3 2.1-1.1 2.3-2.8zm-4.1 6.1c-.5 2.2-4.1 1-5.3.7l.9-3.8c1.2.3 4.9.9 4.4 3.1zm.5-6.2c-.5 2-3.5 1-4.5.7l.8-3.4c1 .2 4.1.7 3.7 2.7z" fill="white" />
      </svg>
    );
  }

  if (clean === 'ETH') {
    return (
      <svg width={size} height={size} viewBox="0 0 32 32" fill="none" xmlns="http://www.w3.org/2000/svg" style={{ verticalAlign: 'middle' }}>
        <circle cx="16" cy="16" r="16" fill="#627EEA" />
        <path d="M16.4 5v7.6l6.2 2.8L16.4 5z" fill="white" fillOpacity="0.6" />
        <path d="M16.4 5L10.2 15.4l6.2-2.8V5z" fill="white" />
        <path d="M16.4 20.8v6.2l6.2-8.7-6.2 2.5z" fill="white" fillOpacity="0.6" />
        <path d="M16.4 27v-6.2l-6.2-2.5L16.4 27z" fill="white" />
        <path d="M16.4 19.6l6.2-4.2-6.2-2.8v7z" fill="white" fillOpacity="0.2" />
        <path d="M10.2 15.4l6.2 4.2v-7l-6.2 2.8z" fill="white" fillOpacity="0.6" />
      </svg>
    );
  }

  if (clean === 'BNB') {
    return (
      <svg width={size} height={size} viewBox="0 0 32 32" fill="none" xmlns="http://www.w3.org/2000/svg" style={{ verticalAlign: 'middle' }}>
        <circle cx="16" cy="16" r="16" fill="#F3BA2F" />
        <path d="M16 11.2l3.4 3.4 1.8-1.8L16 7.6l-5.2 5.2 1.8 1.8 3.4-3.4zm6.8 4.8l1.8-1.8L21.2 11l-1.8 1.8 3.4 3.4zm0 1.2l-3.4 3.4 1.8 1.8 5.2-5.2-1.8-1.8zm-6.8 4.8l-3.4-3.4-1.8 1.8 5.2 5.2 5.2-5.2-1.8-1.8-3.4 3.4zm-6.8-4.8l-1.8 1.8L10.8 21l1.8-1.8-3.4-3.4zm0-1.2l3.4-3.4-1.8-1.8-5.2 5.2 1.8 1.8zm6.8-.6l2.1-2.1-2.1-2.1-2.1 2.1 2.1 2.1z" fill="black" />
      </svg>
    );
  }

  if (clean === 'USDT') {
    return (
      <svg width={size} height={size} viewBox="0 0 32 32" fill="none" xmlns="http://www.w3.org/2000/svg" style={{ verticalAlign: 'middle' }}>
        <circle cx="16" cy="16" r="16" fill="#26A17B" />
        <path d="M17.9 13.9V13.8h4.1V10H10v3.8h4.1v.1c-2.4 0-4.3 1.1-4.3 2.5 0 1.2 1.5 2.2 3.5 2.4l-.8 3.3h3l.8-3.3c2-.2 3.5-1.2 3.5-2.4.1-1.4-1.8-2.5-4.2-2.5zm0 2.2c-.1.7-1.1 1.2-2.3 1.3l-.1-.4v-.9h-.2l-.1.4c-1.2-.1-2.2-.6-2.3-1.3-.1-.5.5-1 1.6-1.1h1.7c1.1.1 1.7.6 1.7 1.1z" fill="white" />
      </svg>
    );
  }

  if (clean === 'SOL') {
    return (
      <svg width={size} height={size} viewBox="0 0 32 32" fill="none" xmlns="http://www.w3.org/2000/svg" style={{ verticalAlign: 'middle' }}>
        <circle cx="16" cy="16" r="16" fill="black" />
        <defs>
          <linearGradient id="solG" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#00FFA3" />
            <stop offset="50%" stopColor="#85E3FF" />
            <stop offset="100%" stopColor="#DC1FFF" />
          </linearGradient>
        </defs>
        <path d="M23.2 21.2l-2.4 2.4H8.8l2.4-2.4h12zm0-5.8l-2.4 2.4H8.8l2.4-2.4h12zm-2.4-3.4H11.2l-2.4-2.4h12l2.4 2.4z" fill="url(#solG)" />
      </svg>
    );
  }

  if (clean === 'XRP') {
    return (
      <svg width={size} height={size} viewBox="0 0 32 32" fill="none" xmlns="http://www.w3.org/2000/svg" style={{ verticalAlign: 'middle' }}>
        <circle cx="16" cy="16" r="16" fill="#23292F" />
        <path d="M9.5 8l13 10.4-3.2 2.6L6.3 10.6 9.5 8zm13 16L9.5 13.6l3.2-2.6 13 10.4-3.2 2.6z" fill="white" />
      </svg>
    );
  }

  if (clean === 'LINK') {
    return (
      <svg width={size} height={size} viewBox="0 0 32 32" fill="none" xmlns="http://www.w3.org/2000/svg" style={{ verticalAlign: 'middle' }}>
        <circle cx="16" cy="16" r="16" fill="#2A5ADA" />
        <path d="M16 7.5l6.5 3.8v7.4L16 22.5l-6.5-3.8v-7.4L16 7.5zm4.8 4.6l-4.8-2.8-4.8 2.8v5.6l4.8 2.8 4.8-2.8v-5.6z" fill="white" />
      </svg>
    );
  }

  if (clean === 'ADA') {
    return (
      <svg width={size} height={size} viewBox="0 0 32 32" fill="none" xmlns="http://www.w3.org/2000/svg" style={{ verticalAlign: 'middle' }}>
        <circle cx="16" cy="16" r="16" fill="#0033AD" />
        <path d="M16 11.2a1 1 0 100-2 1 1 0 000 2zm3.3 1.1a1 1 0 100-2 1 1 0 000 2zm-6.6 0a1 1 0 100-2 1 1 0 000 2zm4.8 3.2a1.2 1.2 0 100-2.4 1.2 1.2 0 000 2.4zm-2.8 0a1.2 1.2 0 100-2.4 1.2 1.2 0 000 2.4zm5.5 2.1a1 1 0 100-2 1 1 0 000 2zm-8.2 0a1 1 0 100-2 1 1 0 000 2zm4.1 2.2a1 1 0 100-2 1 1 0 000 2z" fill="white" />
      </svg>
    );
  }

  if (clean === 'DOGE') {
    return (
      <svg width={size} height={size} viewBox="0 0 32 32" fill="none" xmlns="http://www.w3.org/2000/svg" style={{ verticalAlign: 'middle' }}>
        <circle cx="16" cy="16" r="16" fill="#C2A633" />
        <path d="M11 9h4.8c3.2 0 5.2 1.8 5.2 4.8s-2 4.8-5.2 4.8H11V9zm2.8 2.5v4.6h1.5c1.5 0 2.2-.8 2.2-2.3s-.7-2.3-2.2-2.3h-1.5z" fill="white" />
        <path d="M9 13h4v1.5H9V13z" fill="white" />
      </svg>
    );
  }

  // Beautiful modern gradient fallback badge for other altcoins
  const colors = [
    ['#8B5CF6', '#EC4899'], // Violet to Pink
    ['#3B82F6', '#10B981'], // Blue to Green
    ['#F59E0B', '#EF4444'], // Amber to Red
    ['#06B6D4', '#3B82F6'], // Cyan to Blue
  ];
  const hash = clean.split('').reduce((acc, char) => acc + char.charCodeAt(0), 0);
  const selectedColors = colors[hash % colors.length];

  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" xmlns="http://www.w3.org/2000/svg" style={{ verticalAlign: 'middle' }}>
      <defs>
        <linearGradient id={`grad-${clean}`} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor={selectedColors[0]} />
          <stop offset="100%" stopColor={selectedColors[1]} />
        </linearGradient>
      </defs>
      <circle cx="16" cy="16" r="16" fill={`url(#grad-${clean})`} />
      <text
        x="16"
        y="21"
        textAnchor="middle"
        fill="#FFFFFF"
        fontSize="12"
        fontWeight="bold"
        fontFamily="system-ui, -apple-system, sans-serif"
        letterSpacing="-0.5px"
      >
        {clean.slice(0, 3)}
      </text>
    </svg>
  );
}
