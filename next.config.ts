import type { NextConfig } from "next";

// Tests that boot `next dev` in parallel each get their own output directory.
// Production and `next build` keep `.next` unless this is a relative test dir.
const distDir = process.env.NEXT_DIST_DIR;
const nextConfig: NextConfig = {
  ...(distDir && /^\.next-[a-z0-9-]+$/.test(distDir) ? { distDir } : {}),
  experimental: {
    authInterrupts: true,
  },
  async redirects() {
    return [
      { source: "/patients", destination: "/pacientes", permanent: false },
      { source: "/patient/:id", destination: "/pacientes/:id", permanent: false },
      { source: "/home", destination: "/", permanent: false },
      { source: "/inicio", destination: "/", permanent: false },
      { source: "/settings", destination: "/config/horario", permanent: false },
      { source: "/configuracion", destination: "/config/horario", permanent: false },
      { source: "/labs", destination: "/pacientes", permanent: false },
      { source: "/laboratorios", destination: "/pacientes", permanent: false },
      { source: "/recetas", destination: "/pacientes", permanent: false },
      { source: "/prescriptions", destination: "/pacientes", permanent: false },
      { source: "/encounters", destination: "/agenda", permanent: false },
      { source: "/consultation", destination: "/agenda", permanent: false },
      { source: "/inventario", destination: "/farmacia", permanent: false },
      { source: "/medicamentos", destination: "/farmacia", permanent: false },
      { source: "/pharmacy", destination: "/farmacia", permanent: false },
      { source: "/practitioners", destination: "/personal", permanent: false },
      { source: "/medicos", destination: "/personal", permanent: false },
      { source: "/planteles", destination: "/config/sedes", permanent: false },
      { source: "/facilities", destination: "/config/sedes", permanent: false },
      { source: "/locations", destination: "/config/sedes", permanent: false },
      { source: "/vault", destination: "/boveda", permanent: false },
      { source: "/profile", destination: "/perfil", permanent: false },
      { source: "/login", destination: "/acceso", permanent: false },
    ];
  },
};

export default nextConfig;
