# Where on Earth

Open the game at `http://YOUR-HOME-ASSISTANT-IP:7790` (or press **Open web UI**).

## Configuration

- **maps_key**: your Google Maps API key (Maps JavaScript API enabled). The server hands it to the game page, so friends don't need their own. Leave it empty and each player pastes their own key on the start screen.

Because the page uses the key in the browser, restrict it in Google Cloud Console → Credentials:

- **API restrictions**: Maps JavaScript API only.
- **Application restrictions → Websites**: add every address people use to open the game, for example `http://192.168.1.20:7790/*` and, if friends play from outside, your public address or domain.

## Playing

- **Play solo**, or **Host a game** and send friends the invite link or 5-letter code (up to 8 players).
- The host picks the region (worldwide, a continent or a country), time per round, movement and number of rounds.
- With a time limit on, points are multiplied by how fast you guessed: 1.0 instantly, down to 0.5 at the buzzer. The server times every guess, and the answer is only sent out at the reveal.
- Reloading the page keeps your place in the game.

## Letting friends in from outside your home

Nabu Casa remote access only covers Home Assistant itself, not add-on ports. To let friends join from elsewhere, either forward TCP port 7790 on your router to your Home Assistant machine, or put the game behind a tunnel or reverse proxy you already use (for example a Cloudflare Tunnel add-on), then add that address to the key's website restrictions.
