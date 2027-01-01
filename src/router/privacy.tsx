import LegalDoc from '../components/legal-doc'
import { STUN_HOST, TRACKER_HOSTS } from '../torrent/vpn-config'

const Privacy = () => (
  <LegalDoc>
    <h1>Privacy</h1>
    <div className="updated">Last updated 1 January 2027</div>

    <p>
      Ripple needs no account and runs no analytics. Used without an account, it keeps
      everything on your device, and neither Ripple nor FKN stores anything about you on a
      server. A plugin you add may, as its publisher decides.
    </p>

    <h2>What Ripple stores on your device</h2>
    <p>
      Your torrent list and its groups, each torrent&rsquo;s resume data, .torrent file and
      thumbnail, and your settings (such as speed limits, how the list is sorted and whether
      the VPN is on) live in your browser&rsquo;s storage
      (IndexedDB and local storage). Downloaded files live in your browser&rsquo;s storage
      (OPFS). If you choose a folder on your disk, the finished downloads you keep are saved
      there. Once you sign in, Ripple also remembers which FKN account your list and groups
      belong to.
    </p>
    <p>
      If you allow Ripple to save to <a href="https://drive.fkn.app/privacy" target="_blank" rel="noreferrer">Drive</a>,
      Drive receives the files you choose or, with automatic saving on, your finished downloads.
      Drive encrypts them before uploading them to FKN. Ripple remembers their Drive IDs on this device.
    </p>
    <p>
      Like any BitTorrent app, while a
      torrent is active it shares the pieces it has with the other peers of that torrent.
    </p>

    <h2>Background downloads</h2>
    <p>
      If you allow background downloads, the FKN extension keeps Ripple downloading and
      sharing while your browser runs, even with no Ripple tab open. The same VPN and
      seeding settings apply. The extension remembers your permission in this browser
      for the time you choose. Stop it in Ripple&rsquo;s settings or in the extension.
    </p>

    <h2>Library sync when signed in</h2>
    <p>
      If you connect an FKN account, Ripple keeps a copy of your library in that
      account&rsquo;s FKN cloud storage, so it follows you across devices. For each torrent
      that is its magnet link, name, size and file list, where it is saved, when you added it,
      and its totals (data downloaded and uploaded, time active and seeding). It also keeps the
      torrents you removed and when, so other devices remove them too, your groups (each
      group&rsquo;s name, and which torrents were put in it or taken out and when), one
      thumbnail picture per torrent, plus your group icons, custom list order and settings (such as
      language, speed and seeding limits, list view and whether the VPN is on). Each torrent&rsquo;s
      .torrent file syncs too, with its tracker addresses. Library sync leaves out the downloaded files themselves.
    </p>
    <p>
      All of it is encrypted in your browser before it is uploaded, so FKN stores it without
      being able to read it. File names stay visible to FKN, but they do not say which
      torrents you have. Without an account connected, nothing is synced.
    </p>

    <h2>Video playback</h2>
    <p>
      By default, Ripple opens videos in Media Player, another FKN app. Your browser loads it
      from registry.npmjs.org and unpkg.com, which see your IP address. Media Player gets the
      parts of the video it reads, its size, downloaded ranges and playback preferences.
      It keeps your player settings in your FKN account when you sign in.
      You can choose Ripple&rsquo;s built-in player in Settings on this device.
    </p>

    <h2>Group links</h2>
    <p>
      A group&rsquo;s link holds the group&rsquo;s name and, for each of its torrents, its magnet
      link without its name: the info hash, trackers, web seeds and any other part of it. All of it
      is after the # in the address, a part browsers never send to a server, so opening the link
      shows the server a visit to /add and nothing of the group. A torrent added on this device
      from a .torrent file marked private is left out. Like any link, it stays wherever you paste
      it, and whoever has it can read it.
    </p>

    <h2>The VPN and your IP address</h2>
    <p>
      With the VPN on, which is how Ripple starts, connections to peers and to trackers are
      tunneled through the FKN relay rather than opened directly, so the other peers in a
      swarm and its trackers see the relay&rsquo;s IP address, not yours, unless you chose
      This computer in FKN&rsquo;s Server card. The relay also looks
      up the names of trackers. It forwards traffic without storing it. Usage metering for the
      free and premium tiers is anonymized with daily-rotating keys and purged within about a
      day, so past transfers cannot be mapped back to a person, by us or anyone else. The full
      details are in the{' '}
      <a href="https://fkn.app/privacy" target="_blank" rel="noreferrer noopener">
        FKN platform privacy policy
      </a>.
    </p>
    <p>
      If you run FKN Desktop beside your browser and choose This computer in FKN&rsquo;s Server
      card, Ripple&rsquo;s connections and name lookups go through your own connection even with
      the VPN on, so peers, every tracker a torrent names, its web seeds, the computers of the
      DHT, and your device&rsquo;s name server see your IP address instead of the relay&rsquo;s.
    </p>
    <p>
      With the VPN off, Ripple connects to peers straight from your browser, and nothing
      passes through the FKN relay. Your IP address is then seen by:
    </p>
    <ul data-testid="vpn-off-hosts">
      <li>the other peers of each torrent that is running;</li>
      <li>
        the trackers Ripple announces those torrents to: {TRACKER_HOSTS.join(' and ')}, and any
        WebSocket tracker a torrent names itself. A tracker also sees which torrents they are.
        A torrent marked private is announced to its own trackers only, once Ripple has read
        that mark;
      </li>
      <li>
        in FKN Desktop, where Ripple then has your computer&rsquo;s own connection: every tracker a
        torrent names, its web seeds, and the computers of the DHT, the network that finds peers
        without a tracker. They see which torrents they are asked for;
      </li>
      <li>{STUN_HOST}, which tells your browser its public address and sees nothing about your torrents;</li>
      <li>the name server your device uses, which is asked for the addresses of those hosts as it is for any site.</li>
    </ul>
    <p>
      The VPN setting is kept in your browser&rsquo;s storage. Without an FKN account, a player
      embedded in another site keeps its own. With an FKN account connected, the VPN setting
      syncs across Ripple and embedded players through that account&rsquo;s encrypted FKN cloud
      storage.
    </p>

    <h2>Plugins</h2>
    <p>
      A plugin you add runs apart from Ripple and can use only what you turned on for it in
      Settings. Depending on that, it can see your torrent list, add torrents, pause, change or
      group them, add trackers to them (which tells those trackers about the torrent), and see
      your connection status, read and play your downloaded files, move them to and from your
      folder, remove torrents, see the addresses of the peers you are connected to, and see what
      you download, to send you parts of it. A plugin can send what it sees to its publisher or to
      any site. Ripple hands it nothing of your FKN account, never the keys in private
      trackers&rsquo; addresses, and nothing of other plugins.
    </p>
    <p>
      A plugin makes its own requests to the sites it uses. Ripple tells each plugin whether the
      VPN is on, and plugins must send their requests through the FKN relay while it is. Ripple
      cannot check that a plugin does, so a plugin may show your IP address to the sites it
      reaches. Torrents a plugin adds download like your own, through the relay while the VPN is
      on, and count toward your daily FKN quota.
    </p>
    <p>
      On this device, FKN keeps which plugins you added, and Ripple keeps what you turned on for
      each one and the data each plugin asks it to keep. Removing a plugin in Settings deletes all
      of it; the torrents it added stay in your list. What a plugin keeps elsewhere is up to its
      publisher.
    </p>

    <h2>Your control</h2>
    <p>
      Removing a torrent deletes its downloaded files from your browser&rsquo;s storage. Copies in
      Drive, files in a folder on your disk and the files you made a torrent from stay where they are. Clearing this
      site&rsquo;s data in your browser removes everything Ripple stored in your browser. The
      plugins you added are kept by FKN on this device, so remove them in Settings first.
    </p>
    <p>
      Ripple itself has no account to delete. Disconnecting your FKN account stops the sync.
      Removing a torrent also removes it from the synced list and deletes its synced
      thumbnail and .torrent file; it stays in the groups it was in until you delete them.
      Deleting your FKN account at{' '}
      <a href="https://fkn.app" target="_blank" rel="noreferrer noopener">fkn.app</a>{' '}
      deletes everything Ripple stored in it.
    </p>

    <h2>Contact</h2>
    <p>
      Questions about privacy? Reach us at{' '}
      <a href="mailto:admin@horionsoftware.com">admin@horionsoftware.com</a>.
    </p>
  </LegalDoc>
)

export default Privacy
