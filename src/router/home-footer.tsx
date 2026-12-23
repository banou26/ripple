import type { RateLimits } from '../torrent/rate-limits'

import { Github } from 'lucide-react'
import { useIntl } from 'react-intl'
import { Link } from 'react-router-dom'

import { hint } from '../components/hint'
import { formatLimit } from '../torrent/rate-limits'

// a brand and a build, the same in every language
const GITHUB = 'GitHub'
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

  return (
    <footer>
      <a href="https://fkn.app" target="_blank" rel="noreferrer">{intl.formatMessage({ id: 'Powered by FKN', defaultMessage: 'Powered by FKN' })}</a>
      <Link to="/legal">{intl.formatMessage({ id: 'Legal', defaultMessage: 'Legal' })}</Link>
      <Link to="/privacy">{intl.formatMessage({ id: 'Privacy', defaultMessage: 'Privacy' })}</Link>
      <span className="source">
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
            className={sessionLimits.down > 0 ? 'on' : undefined}
            aria-label={downWords}
            data-arrow={intl.formatMessage({ id: '↓ {speed}', defaultMessage: '↓ {speed}' }, { speed: downLimit })}
            onClick={() => onLimit('down')}
          >
            <span>{downWords}</span>
          </button>
          <button
            className={sessionLimits.up > 0 ? 'on' : undefined}
            aria-label={upWords}
            data-arrow={intl.formatMessage({ id: '↑ {speed}', defaultMessage: '↑ {speed}' }, { speed: upLimit })}
            onClick={() => onLimit('up')}
          >
            <span>{upWords}</span>
          </button>
        </div>
      </div>
    </footer>
  )
}
