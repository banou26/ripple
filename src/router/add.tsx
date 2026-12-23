import { Navigate, useLocation, useSearchParams } from 'react-router-dom'

import { namedMagnet } from './add-request'
import { getRoutePath, Route } from './path'

// A group stays after the `#`, which no server receives: in the query, a reload would hand it to the host.
// `replace`, so Back returns to the linking site rather than to a redirect that sends the person forward again.
const Add = () => {
  const [params] = useSearchParams()
  const { hash } = useLocation()
  if (hash && !params.has('magnet')) return <Navigate to={`${getRoutePath(Route.HOME)}?group${hash}`} replace/>
  const query = new URLSearchParams({ add: namedMagnet(params.get('magnet') ?? '', params.get('name')) })
  return <Navigate to={`${getRoutePath(Route.HOME)}?${query.toString()}`} replace/>
}

export default Add
