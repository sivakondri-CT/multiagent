import argparse
import re
from pathlib import Path

from playwright.sync_api import TimeoutError, expect, sync_playwright


def skip_ad(player):
    ad = player.and_(player.page.locator('.ad-showing'))
    if not ad.count():
        print('Ad not observed')
        return
    skip = player.locator('.ytp-skip-ad-button, .ytp-ad-skip-button-modern, .ytp-ad-skip-button').first
    try:
        skip.click(timeout=8000)
    except TimeoutError:
        print('Skip unavailable; waiting for ad to finish')
    ad.wait_for(state='detached', timeout=45000)


def main():
    parser = argparse.ArgumentParser(description='YouTube browser smoke test')
    parser.add_argument('url', help='Public YouTube watch URL')
    parser.add_argument('--quality', default='720p')
    parser.add_argument('--seconds', type=int, default=15, choices=range(2, 121), metavar='2–120')
    parser.add_argument('--screenshot', type=Path, default=Path('youtube-smoke.png'))
    args = parser.parse_args()

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=False)
        try:
            page = browser.new_page()
            page.set_default_timeout(10000)
            page.goto(args.url, wait_until='domcontentloaded', timeout=60000)
            player = page.locator('#movie_player')
            expect(player).to_be_visible(timeout=30000)
            video = player.locator('video.html5-main-video')
            if video.evaluate('(video) => video.paused'):
                player.locator('.ytp-play-button').click()
            page.wait_for_function('''() => {
                const player = document.querySelector('#movie_player');
                const video = player?.querySelector('video');
                return player?.classList.contains('ad-showing') || video?.currentTime > 0;
            }''', timeout=20000)
            skip_ad(player)

            player.click(button='right')
            player.get_by_text('Stats for nerds', exact=True).click()
            stats = player.locator('.ytp-sfn-content')
            expect(stats).to_be_visible()

            player.click(button='right')
            loop = player.locator('.ytp-menuitem:visible').filter(has_text=re.compile(r'^Loop$')).first
            if loop.get_attribute('aria-checked') != 'true':
                loop.click()
            else:
                page.keyboard.press('Escape')

            player.locator('.ytp-settings-button').click()
            player.get_by_text('Quality', exact=True).click()
            auto = player.get_by_text('Auto', exact=True)
            expect(auto).to_be_visible()
            requested = player.locator('.ytp-menuitem-label:visible').filter(has_text=args.quality).first
            if requested.count():
                requested.click()
                print(f'Selected quality: {args.quality}')
            else:
                auto.click()
                print(f'{args.quality} unavailable; selected Auto')

            try:
                player.locator('.ytp-fullscreen-button').click(timeout=5000)
                page.wait_for_function('Boolean(document.fullscreenElement)', timeout=5000)
            except TimeoutError:
                print('Full-screen unavailable; continuing in window')

            start = video.evaluate('(video) => video.currentTime')
            initial_stats = stats.inner_text()
            print('Initial stats:\n' + initial_stats)
            page.wait_for_timeout(args.seconds * 1000)
            end = video.evaluate('(video) => video.currentTime')
            final_stats = stats.inner_text()
            print('Final stats:\n' + final_stats)
            if not video.evaluate('(video) => video.paused'):
                player.locator('.ytp-play-button').click()
            page.screenshot(path=str(args.screenshot))
            frames = [re.search(r'dropped\s+of\s+([\d,]+)', sample) for sample in (initial_stats, final_stats)]
            if all(frames):
                first, last = (int(match.group(1).replace(',', '')) for match in frames)
                if last <= first:
                    raise AssertionError(f'Total frames did not increase ({first} to {last})')
            elif end <= start:
                raise AssertionError(f'Playback time did not advance ({start:.1f}s to {end:.1f}s)')
            else:
                print('Total frame count unavailable; verified playback using elapsed time')
            print(f'PASS: Playback verified; player time {start:.1f}s to {end:.1f}s')
        finally:
            browser.close()


if __name__ == '__main__':
    main()
