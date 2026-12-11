import Image from "next/image";
import Link from "next/link";
import { BRAND } from "@/lib/brand";

/** The GMBmirror lockup (mark + "GMB Mirror"), from public/brand/gmbmirror-logo.png (1200×196, transparent). */
export const LOGO_SRC = "/brand/gmbmirror-logo.png";
const LOGO_RATIO = 1200 / 196;

export function Logo({ href = "/", height = 30 }: { href?: string; height?: number }) {
  return (
    <Link href={href} className="inline-flex items-center" aria-label={`${BRAND.name} home`}>
      <Image src={LOGO_SRC} alt={BRAND.name} width={Math.round(height * LOGO_RATIO)} height={height} priority unoptimized />
    </Link>
  );
}
