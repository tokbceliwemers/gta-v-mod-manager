import { createRoot } from 'react-dom/client';
import { GlowingEffect } from './glowing-effect.jsx';
import { Spotlight } from './spotlight.jsx';
import {
  createIcons, ArrowDownUp, Box, CarFront, Check, ChevronDown, ChevronLeft, ChevronRight,
  CodeXml, Compass, Crosshair, Download, ExternalLink, FileArchive, FolderOpen, Grid2x2,
  Layers, List, Map, PackagePlus, Paintbrush, Play, RefreshCw, Search, Settings,
  Shapes, ShieldCheck, SlidersHorizontal, UserRound, Wrench, X
} from 'lucide';

createIcons({
  icons: {
    ArrowDownUp, Box, CarFront, Check, ChevronDown, ChevronLeft, ChevronRight, CodeXml,
    Compass, Crosshair, Download, ExternalLink, FileArchive, FolderOpen, Grid2x2,
    Layers, List, Map, PackagePlus, Paintbrush, Play, RefreshCw, Search, Settings,
    Shapes, ShieldCheck, SlidersHorizontal, UserRound, Wrench, X
  },
  attrs: { 'aria-hidden': 'true' },
  inTemplates: true
});

const effects = document.querySelector('#discover-effects');
if (effects) {
  createRoot(effects).render(
    <>
      <Spotlight fill="#c5b0ff" />
      <GlowingEffect surface={effects.parentElement} />
    </>
  );
}
