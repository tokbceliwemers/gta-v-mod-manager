import { createRoot } from 'react-dom/client';
import { GlowingEffect } from './glowing-effect.jsx';
import { Spotlight } from './spotlight.jsx';

const effects = document.querySelector('#discover-effects');
if (effects) {
  createRoot(effects).render(
    <>
      <Spotlight fill="#c5b0ff" />
      <GlowingEffect surface={effects.parentElement} />
    </>
  );
}
