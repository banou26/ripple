import type { RateLimits } from '../torrent/rate-limits'

import { Github } from 'lucide-react'
import { useIntl } from 'react-intl'
import { Link } from 'react-router-dom'

import { hint } from '../components/hint'
import { formatLimit, lowLimitWarning } from '../torrent/rate-limits'

// a brand and a build, the same in every language
const GITHUB = 'GitHub'
const DISCORD = 'The Orange Room on Discord'
const INVITE = 'https://discord.gg/ng6MtBRjUV'
const REPOSITORY = 'https://github.com/banou26/ripple'
const BUILD = `v${__APP_VERSION__} · ${__COMMIT_HASH__.slice(0, 7)}`

type FooterProps = {
  sessionLimits: RateLimits
  onLimit: (direction: 'down' | 'up') => void
}

export const HomeFooter = ({ sessionLimits, onLimit }: FooterProps) => {
  const intl = useIntl()
  const downLimit = formatLimit(sessionLimits.down, intl)
  const upLimit = formatLimit(sessionLimits.up, intl)
  const downWords = intl.formatMessage({ id: '{limit} down', defaultMessage: '{limit} down' }, { limit: downLimit })
  const upWords = intl.formatMessage({ id: '{limit} up', defaultMessage: '{limit} up' }, { limit: upLimit })
  const downWarning = lowLimitWarning(sessionLimits.down, 'down', intl)
  const upWarning = lowLimitWarning(sessionLimits.up, 'up', intl)

  return (
    <footer>
      <a href="https://fkn.app" target="_blank" rel="noreferrer">{intl.formatMessage({ id: 'Powered by FKN', defaultMessage: 'Powered by FKN' })}</a>
      <Link to="/legal">{intl.formatMessage({ id: 'Legal', defaultMessage: 'Legal' })}</Link>
      <Link to="/privacy">{intl.formatMessage({ id: 'Privacy', defaultMessage: 'Privacy' })}</Link>
      <span className="source">
        <a className="community" href={INVITE} target="_blank" rel="noreferrer" aria-label={DISCORD} {...hint(DISCORD)}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z" />
          </svg>
        </a>
        <a className="github" href={REPOSITORY} target="_blank" rel="noreferrer" aria-label={GITHUB} {...hint(GITHUB)}>
          <Github size={16} aria-hidden="true"/>
        </a>
        <a
          className="build"
          href={`${REPOSITORY}/commit/${__COMMIT_HASH__}`}
          target="_blank"
          rel="noreferrer"
          {...hint(intl.formatMessage({ id: 'commit {hash}', defaultMessage: 'commit {hash}' }, { hash: __COMMIT_HASH__ }))}
        >
          {BUILD}
        </a>
      </span>
      <div className="controls">
        <div className="folder">
          <span>{intl.formatMessage({ id: 'Speed', defaultMessage: 'Speed' })}</span>
          <button
            className={sessionLimits.down > 0 ? (downWarning ? 'on low' : 'on') : undefined}
            aria-label={downWords}
            data-arrow={intl.formatMessage({ id: '↓ {speed}', defaultMessage: '↓ {speed}' }, { speed: downLimit })}
            onClick={() => onLimit('down')}
            {...hint(downWarning)}
          >
            <span>{downWords}</span>
          </button>
          <button
            className={sessionLimits.up > 0 ? (upWarning ? 'on low' : 'on') : undefined}
            aria-label={upWords}
            data-arrow={intl.formatMessage({ id: '↑ {speed}', defaultMessage: '↑ {speed}' }, { speed: upLimit })}
            onClick={() => onLimit('up')}
            {...hint(upWarning)}
          >
            <span>{upWords}</span>
          </button>
        </div>
      </div>
    </footer>
  )
}
