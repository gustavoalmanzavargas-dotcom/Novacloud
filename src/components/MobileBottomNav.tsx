import React from 'react';
import { Home, Cpu, AppWindow, Network, Menu } from 'lucide-react';
import { ActiveView } from '../types';

// Phone navigation (<=768px only, see index.css): main sections plus
// More, which opens the drawer with every console service. Desktop
// keeps the sidebar and never sees this bar.
const items: Array<{ view: ActiveView; label: string; icon: any }> = [
  { view: 'home', label: 'Home', icon: Home },
  { view: 'compute', label: 'Compute', icon: Cpu },
  { view: 'applications', label: 'Apps', icon: AppWindow },
  { view: 'networking', label: 'Network', icon: Network },
];

export const MobileBottomNav: React.FC<{
  activeView: ActiveView;
  onNavigate: (view: ActiveView) => void;
  onMore: () => void;
  themeMode?: 'dark' | 'light';
}> = ({ activeView, onNavigate, onMore, themeMode = 'dark' }) => {
  const isLight = themeMode === 'light';
  const base = 'flex-1 flex flex-col items-center gap-0.5 py-2 text-[11px] font-medium cursor-pointer';
  return (
    <nav aria-label="Mobile"
      className={`mobile-bottom-nav border-t ${isLight ? 'bg-white border-slate-200 text-slate-500' : 'bg-slate-950 border-slate-800 text-slate-400'}`}>
      {items.map((item) => (
        <button key={item.view} onClick={() => onNavigate(item.view)}
          className={`${base} ${activeView === item.view ? (isLight ? 'text-cyan-700' : 'text-cyan-300') : ''}`}>
          <item.icon size={20} />
          {item.label}
        </button>
      ))}
      <button onClick={onMore} aria-label="More sections" className={base}>
        <Menu size={20} />
        More
      </button>
    </nav>
  );
};
