import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ProductBuy } from '@/components/store/ProductBuy';
import { ProductGallery } from '@/components/store/ProductGallery';
import { ProductShare } from '@/components/store/ProductShare';
import { PersonalShelf } from '@/components/store/PersonalShelf';
import { Shelf } from '@/components/store/Shelf';
import { money } from '@/lib/format';
import { categoryById, isNewArrival, salePercent, sizeGuideFor } from '@/lib/store/model';
import { jsonLd, productGraph, productSummary } from '@/lib/store/seo';
import { siteUrl } from '@/lib/store/site';
import { productHdPath, productPictures } from '@/lib/store/paths';
import { fetchBranchProduct } from '@/lib/store/branch-server';
import { fetchCatalog, fetchProduct, fetchStoreConfig, STORE_REVALIDATE, fetchCategories } from '@/lib/store/server';

export const revalidate = STORE_REVALIDATE;

/**
 * No product is built ahead of time, but declaring the list makes each product
 * page render once on its first visit and then come from Vercel's cache for a
 * minute (ISR). Without it Next renders the page on every single request —
 * about a second of server work before the customer sees anything.
 */
export const dynamicParams = true;
export function generateStaticParams(): { id: string }[] {
  return [];
}

type Props = { params: { id: string }; searchParams?: { branch?: string } };

/** Folds Arabic letter variants so "اديدس" and "أديداس" compare equal enough. */
function normalizeName(text: string): string {
  return text
    .toLowerCase()
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[^\p{L}\p{N}]/gu, '')
    .replace(/ا/g, '');
}

/** Name, price and picture in the link preview when a product is shared. */
export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const [item, config, categories] = await Promise.all([fetchProduct(params.id), fetchStoreConfig(), fetchCategories()]);
  if (!item || !(item.listed || item.soldOut)) return { title: 'المنتج غير موجود', robots: { index: false } };
  // Price first: it is what people search with ("سعر اير فورس").
  // One line: the owner's descriptions have line breaks, which search results
  // and link previews show badly.
  const about = (item.description || productSummary(item, config, categoryById(categories, item.category).name)).replace(/\s+/g, ' ').trim();
  const description = `${money(item.price)} — ${about.length > 150 ? `${about.slice(0, 149).trimEnd()}…` : about}`;
  // "أديداس LA72 أبيض" already names the brand; do not say it twice.
  const brand = item.brand && !normalizeName(item.name).includes(normalizeName(item.brand)) ? ` ${item.brand}` : '';
  const image = productHdPath(item);
  const images = productPictures(item).slice(0, 4).map((url) => ({ url }));
  return {
    // "Nike Air Force — أحذية" reads as an answer in a result list.
    // The city in the title: "سامبا الأبيض" is a search a local shop can win.
    title: `${item.name}${brand} — ${categoryById(categories, item.category).name} في ${searchParams?.branch === 'omdurman' ? 'أم درمان' : 'الأبيض'}`,
    description,
    alternates: { canonical: `/p/${item.id}` },
    openGraph: { title: item.name, description, images },
    twitter: { card: 'summary_large_image', title: item.name, description, images: [image] },
  };
}

export default async function ProductPage({ params, searchParams }: Props) {
  const branchId = searchParams?.branch === 'omdurman' ? 'omdurman' : 'elobeid';
  const [baseItem, config, catalog, categories, branchProduct] = await Promise.all([fetchProduct(params.id), fetchStoreConfig(), fetchCatalog(), fetchCategories(), fetchBranchProduct(params.id, branchId)]);
  const item = baseItem ? (branchProduct
    ? { ...baseItem, price: branchProduct.price, compareAtPrice: branchProduct.price < baseItem.compareAtPrice ? baseItem.compareAtPrice : 0, sizes: branchProduct.sizes }
    : { ...baseItem, listed: false, soldOut: true, sizes: baseItem.sizes.map((size) => ({ ...size, state: 'out' as const })) }) : null;
  // A sold-out product keeps its page (and its place in Google) until it is back.
  if (!item || !(item.listed || item.soldOut)) notFound();
  const category = categoryById(categories, item.category);
  const soldOut = !item.listed || item.sizes.every((size) => size.state === 'out');

  // Same department, closest in price first: "ممكن يعجبك" should be affordable alternatives.
  const related = catalog
    .filter((p) => p.category === item.category && p.id !== item.id)
    .sort((a, b) => Math.abs(a.price - item.price) - Math.abs(b.price - item.price))
    .slice(0, 8);
  const off = salePercent(item);
  const fresh = isNewArrival(item, config.newDays);

  return (
    <div className="mx-auto max-w-7xl px-4 pt-5 sm:px-6">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(productGraph(item, config, siteUrl(), category.name)) }} />
      <nav aria-label="مسار الصفحة" className="mb-4 text-[0.84rem] font-bold text-fg-3">
        <Link href="/shop" className="hover:text-fg">
          المنتجات
        </Link>{' '}
        /{' '}
        <Link href={`/shop?c=${item.category}`} className="hover:text-fg">
          {category.name}
        </Link>
      </nav>

      <div className="grid gap-6 md:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] md:gap-10">
        <ProductGallery pictures={productPictures(item)} alt={item.name}>
          <div className="pointer-events-none absolute right-3 top-3 flex flex-col items-start gap-1.5">
            {off > 0 ? (
              <span className="tnum rounded-[3px] bg-brand-500 px-2.5 py-1 font-display text-[0.86rem] font-black text-white">-{off}%</span>
            ) : null}
            {item.badge ? (
              <span className="rounded-[3px] bg-spot px-2.5 py-1 font-display text-[0.86rem] font-black text-on-spot">{item.badge}</span>
            ) : null}
            {soldOut ? (
              <span className="rounded-[3px] bg-fg px-2.5 py-1 font-display text-[0.86rem] font-black text-page">خلص</span>
            ) : fresh ? (
              <span className="rounded-[3px] bg-surface px-2.5 py-1 font-display text-[0.86rem] font-black">وصل جديد</span>
            ) : null}
          </div>
        </ProductGallery>

        <div>
          {item.brand ? <p className="store-kicker !tracking-[0.18em]">{item.brand}</p> : null}
          <h1 className="store-title mt-2 !text-[clamp(1.8rem,4vw,2.8rem)]">{item.name}</h1>
          <p className="mt-4 flex flex-wrap items-baseline gap-x-3">
            <span className="tnum font-display text-[2.2rem] font-black leading-none text-brand-500">{money(item.price)}</span>
            {off > 0 ? (
              <>
                <span className="tnum text-[1.1rem] font-bold text-fg-3 line-through">{money(item.compareAtPrice)}</span>
                <span className="tnum text-[0.9rem] font-black text-good">وفّرت {money(item.compareAtPrice - item.price)}</span>
              </>
            ) : null}
          </p>

          <div className="mt-6">
            {soldOut ? (
              <p className="mb-4 rounded-card bg-sunken px-4 py-3 text-[0.95rem] font-bold leading-relaxed">
                الموديل ده خلص هسع. اضغط على مقاسك ونرسل ليك واتساب أول ما يرجع — أو شوف البدائل تحت.
              </p>
            ) : null}
            <ProductBuy
              item={item}
              whatsapp={config.whatsapp}
              sizeGuide={sizeGuideFor(config, category.sizeKind)}
              category={category}
            />
            <ProductShare name={item.name} path={`/p/${item.id}?branch=${branchId}`} imagePath={productHdPath(item)} />
          </div>

          {/* Always a few words about the product: the owner's description, or one
              written from the facts — a page with only a name and a price gives
              customers and search engines nothing to go on. */}
          <div className="mt-7 border-t border-line pt-5">
            <h2 className="ledger-head !text-[0.82rem]">عن المنتج</h2>
            <p className="whitespace-pre-line leading-relaxed text-fg-2">{item.description || productSummary(item, config, category.name)}</p>
          </div>

          <ul className="mt-7 space-y-2.5 border-t border-line pt-5 text-[0.92rem] text-fg-2">
            <li>
              <span className="font-bold text-fg">التوصيل:</span>{' '}
              {config.deliveryFee > 0 ? `${money(config.deliveryFee)}` : 'مجاني'}
              {config.freeDeliveryOver > 0 ? ` — مجاني للطلبات فوق ${money(config.freeDeliveryOver)}` : ''}
            </li>
            {config.pickupEnabled ? (
              <li>
                <span className="font-bold text-fg">الاستلام من المحل:</span> مجاني — {config.address}
              </li>
            ) : null}
            <li>
              <span className="font-bold text-fg">الدفع:</span> عند الاستلام
            </li>
            <li>
              <span className="font-bold text-fg">الاستبدال:</span> {config.returnPolicy}
            </li>
          </ul>
        </div>
      </div>

      <div className="-mx-4 sm:-mx-6">
        <Shelf title="ممكن يعجبك" items={related} newDays={config.newDays} href={`/shop?c=${item.category}`} />
        <PersonalShelf kind="recent" title="شاهدتها مؤخراً" items={catalog.filter((p) => p.id !== item.id)} newDays={config.newDays} />
      </div>
    </div>
  );
}
